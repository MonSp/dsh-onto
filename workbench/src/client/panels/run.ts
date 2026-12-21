import { h, useState, useEffect, useCallback, useMemo, useRef } from '../react'
import type { ReactNode } from '../types'
import type { Ctx } from '../types'
import { Tag, Row, Card, ErrorBanner, OkBanner, Loading, Field, PipelineView, TimeCell, IdCell, Button, Stat, Input, Select, Textarea, Radio, EmptyState, Table, InlineAlert, Drawer } from '../ui'
import { unwrap, errText, fmt, fmtNum } from '../helpers'
import { C } from '../../ui-kit/tokens'

/* ═══════════════════════════════════════════════════════════════
 * 场景运行
 * ═══════════════════════════════════════════════════════════════ */

/** 六证据态标签（断链显式化）：值→本地化短词；缺失（旧记录/null=缺省）显式「未标注」；
 * 未知态如实回显词面不装懂（与业务页 evidenceStateTag 同口径——同一数据两面不得两义）。 */
function evLabel(t: (k: string) => string, s: string | null | undefined): string {
  const keys: Record<string, string> = {
    observed: 'evObserved', computed: 'evComputed', modeled: 'evModeled',
    predicted: 'evPredicted', recommended: 'evRecommended', committed: 'evCommitted',
  }
  if (s === undefined || s === null || s === '') return t('evUnmarked')
  const key = keys[s]
  return key === undefined ? s : t(key)
}

/** 对比面证据态格：标注本地化短词拼接（不裸显英文枚举）；候选缺席侧「—」与在场未标注
 *（显式「未标注」）两义分列，不合并。 */
function evStatesCell(t: (k: string) => string, states: readonly (string | null | undefined)[] | null | undefined): string {
  if (states === undefined || states === null) return '—'
  const counts = new Map<string, number>()
  for (const s of states) {
    const label = evLabel(t, s)
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const parts = [...counts.entries()].map(([label, n]) => (n > 1 ? `${label}×${n}` : label))
  return parts.join('、') || t('evUnmarked')
}

/** 空数据集判定（W7a）：objects/relations/behaviors/candidates 均空/缺省（含空对象/空骨架/非对象）→ 不发空跑。 */
function isEmptyDataset(v: unknown): boolean {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return true
  const d = v as Record<string, unknown>
  return ['objects', 'relations', 'behaviors', 'candidates'].every((k) => !Array.isArray(d[k]) || (d[k] as unknown[]).length === 0)
}

export function RunPanel(props: {
  t: (k: string) => string
  apis: Ctx
  selected: { name: string; version: string } | null
  /** 零概念上手环（P2）：知识面板带过来的试算草案（运行即试算；跑完回知识库采纳/丢弃）。 */
  trialDraftIds?: string[] | null
  onTrialDone?: () => void
}) {
  const { t, apis, selected, trialDraftIds, onTrialDone } = props
  const [scenarios, setScenarios] = useState<Array<{ id: string; name: string; goal: string }>>([])
  const [scenarioId, setScenarioId] = useState('')
  const [datasetText, setDatasetText] = useState('{\n  "objects": [],\n  "relations": [],\n  "behaviors": [],\n  "candidates": []\n}')
  const [result, setResult] = useState<Record<string, unknown> | null>(null)
  // 答前可答性预检（吸收清单 P0-1 未尽：wire checkAnswerable 已就绪，纯 UI 上墙）
  const [answerability, setAnswerability] = useState<{
    answerable: boolean
    threshold: number
    coverage: number
    checked: number
    satisfied: number
    requiredInputs: string[]
    gaps: Array<{ kind: string; name: string; detail: string; suggestedAction: string }>
  } | null>(null)
  const [enforceAnswerability, setEnforceAnswerability] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  // P1：本地暂存最近 N 次运行（不持久化，v0.4 再入库）
  const [history, setHistory] = useState<Array<{ hid: string; label: string; result: Record<string, unknown> }>>([])
  const [viewHid, setViewHid] = useState('')
  // 持久运行记录（run-insight S2.5）：workspace runs/ 落盘面，两轮对比 + 审计导出。
  const [runs, setRuns] = useState<Array<{
    runId: string
    scenarioId: string
    package: { name: string; version: string }
    datasetDigest: string
    auditPassed: boolean
    savedAt: string
  }>>([])
  const [selA, setSelA] = useState('')
  const [selB, setSelB] = useState('')
  const [diff, setDiff] = useState<Record<string, unknown> | null>(null)
  const [exportInfo, setExportInfo] = useState('')
  // D 包治理链（M2/D）：decision → proposal → action → externalRef
  const [chain, setChain] = useState<Record<string, unknown> | null>(null)
  const [chainRunId, setChainRunId] = useState('')
  // 金标判定（数字链路 Web 面）：机械判定 + 读取审计 + 台账留痕；判定不作认定（人审照走复核面）
  const [goldenId, setGoldenId] = useState('')
  const [judgeOut, setJudgeOut] = useState<Record<string, unknown> | null>(null)
  // P2 批三 W7a：数据来源三入口（文件 / 数据源 / 高级 JSON）+ 受控数据源登记 + 候选证据链折叠
  const [inputMode, setInputMode] = useState<'file' | 'source' | 'json'>('file')
  const [fileDataset, setFileDataset] = useState<unknown>(null)
  const [fileErr, setFileErr] = useState('')
  const [fileName, setFileName] = useState('')
  // 文件读取代次 + 载入标志（清理批-5/6）：代次防连选/卸载竞态；loaded 区分「未选文件」与
  // 「已选但内容为 JSON null」——后者按空数据集如实提示，不再误判为未载入
  const [fileLoaded, setFileLoaded] = useState(false)
  const fileGen = useRef(0)
  useEffect(() => () => {
    fileGen.current++
  }, [])
  const [sources, setSources] = useState<Array<{ sourceId: string; sourceKind?: string }>>([])
  const [sourceId, setSourceId] = useState('')
  const [sourceErr, setSourceErr] = useState('')
  const [sourcesLoaded, setSourcesLoaded] = useState(false)
  const [openEv, setOpenEv] = useState<Record<string, boolean>>({})
  // P2 批四 W7b：运行记录过滤/分页 + 详情抽屉（绑定 A 列 run：摘要/导出审计/治理链/金标判定）
  const [runScope, setRunScope] = useState<'current' | 'all'>('current')
  const [runScenarioFilter, setRunScenarioFilter] = useState('ALL')
  const [runQuery, setRunQuery] = useState('')
  const [runPage, setRunPage] = useState(1)
  const [detailOpen, setDetailOpen] = useState(false)
  const api = apis.remote['ontoRuntime']

  const loadRuns = () => {
    if (!api) return
    void (async () => {
      setError('')
      try {
        const out = unwrap<{ runs: typeof runs }>(await api.listRuns())
        setRuns(out.runs)
      } catch (e) {
        setError(errText(e))
      }
    })()
  }

  useEffect(() => {
    if (!api || !selected) return
    void (async () => {
      setError('')
      try {
        const out = unwrap<{ scenarios: Array<{ id: string; name: string; goal: string }> }>(
          await api.listScenarios({ name: selected.name, version: selected.version }),
        )
        setScenarios(out.scenarios)
        if (out.scenarios.length > 0) setScenarioId((s) => s || out.scenarios[0].id)
      } catch (e) {
        setError(errText(e))
      }
    })()
  }, [apis, selected])

  useEffect(() => {
    loadRuns()
  }, [apis])

  // W7a：受控数据源登记列表（只读；受管未激活包被 assertActive 拒 → sourceErr 显式上墙）
  useEffect(() => {
    if (!api || !selected) return
    let alive = true
    setSources([])
    setSourceId('')
    setSourceErr('')
    setSourcesLoaded(false)
    void (async () => {
      try {
        const out = unwrap<{ sources: Array<{ sourceId: string; sourceKind?: string }> }>(
          await api.listSourceConfigs({ name: selected.name, version: selected.version }),
        )
        const list = Array.isArray(out.sources) ? out.sources : []
        if (!alive) return
        setSources(list)
        setSourceId((cur) => (list.some((s) => s.sourceId === cur) ? cur : list[0]?.sourceId ?? ''))
        setSourcesLoaded(true)
      } catch (e) {
        if (!alive) return
        setSourceErr(errText(e))
        setSourcesLoaded(true)
      }
    })()
    return () => {
      alive = false
    }
  }, [apis, selected])

  // W7b：切包重置记录筛选（scope 当前包/全部 + 场景 + runId）/分页/详情抽屉（防跨包残筛选/残抽屉）
  useEffect(() => {
    setRunScope('current')
    setRunPage(1)
    setRunScenarioFilter('ALL')
    setRunQuery('')
    setDetailOpen(false)
  }, [selected])

  // W7b nit：刷新后场景筛选值若已不在选项内（runs 变化）→ 复位 ALL（防 Select 显示空白）
  useEffect(() => {
    if (runScenarioFilter === 'ALL') return
    if (!runs.some((r) => r.scenarioId === runScenarioFilter)) {
      setRunScenarioFilter('ALL')
      setRunPage(1)
    }
  }, [runs, runScenarioFilter])

  if (!selected) return h('div', { className: 'ow-card' }, h('p', { className: 'ow-note' }, t('none')))
  const res = (viewHid ? history.find((x) => x.hid === viewHid)?.result : result) as {
    humanReviewRequired?: boolean
    reviewGate?: { threshold: number; requireReviewFor: string[] }
    candidates?: Array<{
      candidateId: string
      riskScore: number
      hitRuleIds: string[]
      evidenceChains: Array<{ ruleId: string; score: number; evidence: string }>
      narrative: string[]
      pendingChecks: Array<{ note: string }>
      pendingVerification: boolean
    }>
    excluded?: Array<{ candidateId: string; ruleId: string }>
    audit?: {
      checks: Array<{ check: string; closed: boolean; detail: string }>
      forbiddenPhraseHits: Array<{ phrase: string; where: string }>
      passed: boolean
    }
  } | null
  const resCands = res?.candidates ?? []
  const resAuditChecks = res?.audit?.checks ?? []

  const onPickFile = (file: File | null): void => {
    const gen = ++fileGen.current
    setFileErr('')
    setFileDataset(null)
    setFileLoaded(false)
    setFileName(file ? file.name : '')
    setAnswerability(null) // 换文件即清旧预检报告（清理批-7：数据面已变，旧结论不得驻留）
    if (!file) return
    void (async () => {
      try {
        const text = await file.text()
        if (gen !== fileGen.current) return
        setFileDataset(JSON.parse(text) as unknown)
        setFileLoaded(true)
      } catch (e) {
        if (gen !== fileGen.current) return
        setFileErr(errText(e))
      }
    })()
  }

  const jsonText = datasetText.trim()
  const jsonParse = (() => {
    if (inputMode !== 'json' || jsonText === '') return { ok: true, value: null as unknown }
    try {
      return { ok: true, value: JSON.parse(datasetText) as unknown }
    } catch {
      return { ok: false, value: null as unknown }
    }
  })()
  // 运行前数据准入（W7a）：未填/空数据集/解析失败/数据源未就绪 → 不发空跑（InlineAlert 提示 + 运行禁用）
  const dataBlockReason: string | null =
    inputMode === 'file'
      ? fileErr !== ''
        ? `${t('runFileParseErr')}: ${fileErr}`
        : !fileLoaded
          ? t('runNoFile')
          : isEmptyDataset(fileDataset)
            ? t('runEmptyDataset')
            : null
      : inputMode === 'source'
        ? sourceErr !== ''
          ? sourceErr
          : !sourcesLoaded
            ? t('loading')
            : sources.length === 0
              ? t('runNoSourceRegistered')
              : sourceId === ''
                ? t('runNeedSource')
                : null
        : jsonText === ''
          ? t('runNeedData')
          : !jsonParse.ok
            ? t('errInvalidJson')
            : isEmptyDataset(jsonParse.value)
              ? t('runEmptyDataset')
              : null
  const dataAlertTone: 'warn' | 'err' =
    (inputMode === 'file' && fileErr !== '') || (inputMode === 'json' && !jsonParse.ok && jsonText !== '')
      ? 'err'
      : 'warn'

  // W7b：运行记录过滤（当前包/全部 + 场景 + runId 搜索）+ 分页（每页 10 条；listRuns 一次取全，客户端过滤分页）
  const RUN_PAGE_SIZE = 10
  const selARun = runs.find((r) => r.runId === selA) ?? null
  const scenarioOptions = Array.from(new Set(runs.map((r) => r.scenarioId))).sort()
  const runKeyword = runQuery.trim().toLowerCase()
  const scopedRuns = runs.filter((r) =>
    (runScope === 'all' || (r.package.name === selected.name && r.package.version === selected.version))
    && (runScenarioFilter === 'ALL' || r.scenarioId === runScenarioFilter)
    && (runKeyword === '' || r.runId.toLowerCase().includes(runKeyword)))
  const runTotalPages = Math.max(1, Math.ceil(scopedRuns.length / RUN_PAGE_SIZE))
  const runSafePage = Math.min(Math.max(1, runPage), runTotalPages)
  const pagedRuns = scopedRuns.slice((runSafePage - 1) * RUN_PAGE_SIZE, runSafePage * RUN_PAGE_SIZE)

  const doCompare = (): void => {
    void (async () => {
      setBusy('compare')
      setError('')
      setDiff(null)
      try {
        const out = unwrap<{ diff: Record<string, unknown> }>(
          await api!.compareRuns({ runIdA: selA, runIdB: selB }),
        )
        setDiff(out.diff)
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }
  const doExportAudit = (runId: string): void => {
    void (async () => {
      setBusy('export')
      setError('')
      try {
        const out = unwrap<{ locator: string; manifestLocator: string; chainLocator?: string }>(
          await api!.exportAudit({ runId }),
        )
        setExportInfo([out.locator, out.chainLocator, out.manifestLocator].filter(Boolean).join(' + '))
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }
  const doReviewChain = (runId: string): void => {
    void (async () => {
      setBusy('chain')
      setError('')
      try {
        const out = unwrap<Record<string, unknown>>(await api!.reviewChain({ runId }))
        setChain(out)
        setChainRunId(runId)
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  return h(
    'div',
    { className: 'ow-card' },
    h('h3', { className: 'ow-h2' }, t('tabRun')),
    h('div', { className: 'ow-row' }, h(Loading, { text: busy ? `${t('busy')} (${busy})` : '' })),
    h(ErrorBanner, { text: error }),
    info ? h(OkBanner, { text: info }) : null,
    // 零概念上手环（P2）：试算横幅——草案临时带入（不写包），跑完对照后回知识库采纳/丢弃
    trialDraftIds && trialDraftIds.length > 0
      ? h(
          'div',
          { className: 'ow-note', style: { border: `1px solid ${C.fillStrong}`, background: C.fill, padding: '8px 10px', borderRadius: 6 } },
          `${t('trialBanner')}（${trialDraftIds.length}）`,
          h(Button,
            {
              kind: 'ghost',
              'aria-label': t('close'),
              style: { marginLeft: 8 },
              onClick: () => {
                setInfo('')
                onTrialDone?.()
              },
            },
            '×',
          ),
        )
      : null,
    h(
      Row,
      { label: t('scenario') },
      h(Select, {
        'aria-label': t('scenario'),
        value: scenarioId,
        onChange: (e: { target: { value: string } }) => setScenarioId(e.target.value),
      }, ...scenarios.map((s) => h('option', { key: s.id, value: s.id }, `${s.name} (${s.id})`))),
      h(Button,
        {
          kind: 'default',
          disabled: !!busy || !scenarioId || dataBlockReason !== null,
          onClick: () =>
            void (async () => {
              if (dataBlockReason !== null) {
                setError(dataBlockReason)
                return
              }
              setBusy('run')
              setError('')
              try {
                const out = unwrap<{ result: Record<string, unknown>; trialNotes?: string[] }>(
                  await api!.runScenario({
                    name: selected.name,
                    version: selected.version,
                    scenarioId,
                    // W7a：数据来源三入口——数据源走正式通道 sourceId；文件/高级 JSON 走内联 dataset（互斥）
                    ...(inputMode === 'source'
                      ? { sourceId }
                      : { dataset: inputMode === 'file' ? fileDataset : (JSON.parse(datasetText) as unknown) }),
                    // 零概念上手环（P2）：试算草案临时带入（不写包、不改正式版）
                    ...(trialDraftIds && trialDraftIds.length > 0 ? { trialDraftIds } : {}),
                    // 答前可答性准入闸（P0-1）：勾选后缺数不进 pipeline
                    ...(enforceAnswerability ? { enforceAnswerability: true } : {}),
                  }),
                )
                setResult(out.result)
                setViewHid('')
                const hid = `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
                const label = `${scenarioId} @ ${new Date().toLocaleTimeString()}`
                setHistory((hlist) => [{ hid, label, result: out.result }, ...hlist].slice(0, 10))
                loadRuns()
                if (trialDraftIds && trialDraftIds.length > 0) {
                  // 试算差别提示上墙（非规则空转/越界 update/试算≠采纳——评审 gap-1/2/3）
                  setInfo([t('trialHint'), ...(out.trialNotes ?? [])].join('\n'))
                }
              } catch (e) {
                setError(errText(e))
              } finally {
                setBusy('')
              }
            })(),
        },
        busy === 'run' ? t('busy') : t('runBtn'),
      ),
      // 答前可答性预检（P0-1）：只读预检出缺口与建议动作，可答再进 pipeline
      // W7a：数据源模式禁用并提示（checkAnswerable 不接受 sourceId）；内联数据集（文件/高级 JSON）可用
      h(Button,
        {
          kind: 'ghost',
          disabled: !!busy || !scenarioId || inputMode === 'source' || dataBlockReason !== null,
          title: inputMode === 'source' ? t('runAnswerabilitySourceHint') : undefined,
          onClick: () =>
            void (async () => {
              setBusy('answerability')
              setError('')
              try {
                const dataset = inputMode === 'file' ? fileDataset : (JSON.parse(datasetText) as unknown)
                setAnswerability(unwrap<NonNullable<typeof answerability>>(
                  await api!.checkAnswerable({
                    name: selected.name,
                    version: selected.version,
                    scenarioId,
                    dataset,
                  }),
                ))
              } catch (e) {
                setError(errText(e))
              } finally {
                setBusy('')
              }
            })(),
        },
        busy === 'answerability' ? t('busy') : t('answerabilityBtn'),
      ),
      inputMode === 'source'
        ? h('span', { className: 'ow-note' }, t('runAnswerabilitySourceHint'))
        : null,
      h(
        'label',
        { className: 'ow-note', style: { display: 'inline-flex', gap: 6, alignItems: 'center' } },
        h('input', {
          type: 'checkbox',
          checked: enforceAnswerability,
          onChange: (e: { target: { checked: boolean } }) => setEnforceAnswerability(e.target.checked),
        }),
        t('enforceAnswerability'),
      ),
    ),
    // P2 批三 W7a：数据来源三入口（文件 / 数据源 / 高级 JSON）——原裸 JSON textarea 收进「高级 JSON」
    h(
      'div',
      { className: 'ow-row' },
      h('span', { className: 'ow-label' }, t('dataset')),
      ...([
        ['file', 'runModeFile'],
        ['source', 'runModeSource'],
        ['json', 'runModeJson'],
      ] as const).map(([m, k]) =>
        h(Button, {
          key: m,
          kind: inputMode === m ? 'primary' : 'ghost',
          'aria-pressed': inputMode === m,
          onClick: () => {
            setInputMode(m)
            setAnswerability(null)
          },
        }, t(k)),
      ),
    ),
    inputMode === 'file'
      ? h(
          'div',
          null,
          h(Input, {
            type: 'file',
            accept: '.json',
            'aria-label': t('runPickFile'),
            style: { flex: 'none', minWidth: 260 },
            onChange: (e: { target: { files: FileList | null } }) => {
              const f = e.target.files && e.target.files.length > 0 ? e.target.files[0] : null
              onPickFile(f)
            },
          }),
          fileName !== '' ? h('p', { className: 'ow-note' }, fileName) : null,
        )
      : null,
    inputMode === 'source'
      ? h(
          'div',
          null,
          sourceErr !== ''
            ? h(InlineAlert, { tone: 'err' }, sourceErr)
            : !sourcesLoaded
              ? h(Loading, { text: t('loading') })
              : sources.length === 0
                ? h(EmptyState, { text: t('runNoSourceRegistered') })
                : h(
                    'div',
                    { className: 'ow-row' },
                    h('span', { className: 'ow-label' }, t('srcSource')),
                    h(Select, {
                      className: 'ow-ctx-sel',
                      'aria-label': t('srcSource'),
                      value: sourceId,
                      onChange: (e: { target: { value: string } }) => setSourceId(e.target.value),
                    }, ...sources.map((s) => h('option', { key: s.sourceId, value: s.sourceId }, `${s.sourceId}${s.sourceKind ? `（${s.sourceKind}）` : ''}`))),
                  ),
        )
      : null,
    inputMode === 'json'
      ? h(
          'div',
          null,
          h(
            'div',
            { className: 'ow-row' },
            h(Button, {
              kind: 'ghost',
              onClick: () => {
                setDatasetText('{\n  "objects": [],\n  "relations": [],\n  "behaviors": [],\n  "candidates": []\n}')
                setAnswerability(null) // 编辑 JSON 文本即清旧预检报告（清理批-7）
              },
            }, t('runSkeletonBtn')),
            h('span', { className: 'ow-note' }, t('runSkeletonHint')),
          ),
          h(Textarea, {
            'aria-label': t('dataset'),
            style: { minHeight: 140 },
            value: datasetText,
            onChange: (e: { target: { value: string } }) => {
              setDatasetText(e.target.value)
              setAnswerability(null) // 编辑 JSON 文本即清旧预检报告（清理批-7）
            },
          }),
        )
      : null,
    inputMode !== 'source' && dataBlockReason !== null
      ? h(InlineAlert, { tone: dataAlertTone }, dataBlockReason)
      : null,
    // 可答性预检报告（P0-1）：coverage + 缺口表（含可执行建议动作），可答再进 pipeline
    answerability
      ? h(
          'div',
          { className: 'ow-card' },
          h('h4', { className: 'ow-h2' }, t('answerabilityTitle')),
          h(
            'div',
            { className: 'ow-row' },
            h(Tag, {
              text: answerability.answerable ? t('answerable') : t('notAnswerable'),
              tone: answerability.answerable ? 'ok' : 'warn',
            }),
            h(Stat, {},
              `${t('coverage')}: ${fmt(answerability.coverage)}（${answerability.satisfied}/${answerability.checked}，threshold ${fmtNum(answerability.threshold, 3)}）`),
          ),
          answerability.requiredInputs.length > 0
            ? h('p', { className: 'ow-note' }, `${t('requiredInputs')}: ${answerability.requiredInputs.join('、')}`)
            : null,
          answerability.gaps.length > 0
            ? h(Table, {
                columns: [
                  { key: 'kind', label: 'kind', renderer: (r) => String(r['kind'] ?? '') },
                  { key: 'name', label: t('name'), renderer: (r) => String(r['name'] ?? '') },
                  { key: 'detail', label: t('gaps'), renderer: (r) => String(r['detail'] ?? '') },
                  { key: 'action', label: t('suggestedAction'), renderer: (r) => String(r['action'] ?? '') },
                ],
                rows: answerability.gaps.map((g) => {
                  const action = g.suggestedAction === 'clarify' ? t('actionClarify')
                    : g.suggestedAction === 'query-objects' ? t('actionQuery')
                    : g.suggestedAction === 'switch-scenario' ? t('actionSwitch')
                    : g.suggestedAction
                  return { kind: g.kind, name: g.name, detail: g.detail, action }
                }),
                rowKey: (_, i) => `ag-${i}`,
              })
            : null,
        )
      : null,
    history.length > 0
      ? h(
          Row,
          { label: t('runHistory') },
          ...history.map((x) => {
            const isCurrent = viewHid ? viewHid === x.hid : x === history[0]
            return h(Button, {
              key: x.hid,
              kind: 'ghost',
              'aria-pressed': isCurrent,
              style: isCurrent ? { outline: `2px solid ${C.brand}` } : undefined,
              disabled: !!busy,
              onClick: () => setViewHid(x.hid === viewHid ? '' : x.hid),
            }, x.label)
          }),
        )
      : null,
    res
      ? h(
          'div',
          { className: 'ow-card' },
          h(
            'div',
            { className: 'ow-row' },
            h(Tag, { text: t('humanReview'), tone: 'warn' }),
            h(Tag, {
              text: `${t('audit')}: ${res.audit?.passed ? t('passed') : t('failed')}`,
              tone: res.audit?.passed ? 'ok' : 'err',
            }),
            h(Tag, {
              text: `${t('forbidden')}: ${res.audit?.forbiddenPhraseHits?.length ?? 0}`,
              tone: (res.audit?.forbiddenPhraseHits?.length ?? 0) === 0 ? 'ok' : 'err',
            }),
            // token 清洗（W7a）：原机器 token（reviewGate）→ 人话（zh/en 走 locale；阈值与候选列表不丢）
            h(Stat, {}, `${t('reviewGateLabel')} ${String(res.reviewGate?.threshold ?? '—')}${t('reviewGateSuffix')}${(res.reviewGate?.requireReviewFor ?? []).join(', ') || '—'}`),
          ),
          // 候选结果卡（W7a）：每候选一张卡；证据链折叠展开；空候选 → EmptyState（不渲染空表头）
          ...(resCands.length > 0
            ? resCands.map((c) => {
                const hits = c.hitRuleIds ?? []
                const chains = c.evidenceChains ?? []
                const pchecks = c.pendingChecks ?? []
                const narr = c.narrative ?? []
                const nStates = (c as { narrativeStates?: string[] }).narrativeStates
                const evOpen = !!openEv[c.candidateId]
                return h(
                  Card,
                  { key: c.candidateId, title: c.candidateId },
                  h(
                    'div',
                    { className: 'ow-row' },
                    h(Tag, { text: `${t('riskScore')}: ${fmtNum(c.riskScore)}`, tone: c.riskScore >= 0.75 ? 'err' : undefined }),
                    c.pendingVerification ? h(Tag, { text: t('pendingVerification'), tone: 'warn' }) : null,
                  ),
                  h(
                    'div',
                    { className: 'ow-row' },
                    h('span', { className: 'ow-label' }, t('hits')),
                    ...(hits.length > 0
                      ? hits.map((r) => h(Tag, { key: r, text: r }))
                      : [h('span', { key: 'none', className: 'ow-note' }, '—')]),
                  ),
                  h(
                    Button,
                    {
                      kind: 'ghost',
                      'aria-expanded': evOpen,
                      onClick: () => setOpenEv((m) => ({ ...m, [c.candidateId]: !m[c.candidateId] })),
                    },
                    `${t('evidenceChains')} (${chains.length})`,
                  ),
                  evOpen
                    ? chains.length > 0
                      ? h(
                          'div',
                          { className: 'ow-mono' },
                          ...chains.map((e, k) => {
                            // 六证据态上墙（断链显式化）：每条证据链标证据态；缺标显式「未标注」不裸显
                            const s = (e as { evidenceState?: string }).evidenceState
                            return h('div', { key: k }, `[${evLabel(t, s)}] ${e.ruleId}: ${e.evidence}`)
                          }),
                        )
                      : h('p', { className: 'ow-note' }, '—')
                    : null,
                  pchecks.length > 0
                    ? h(
                        'div',
                        null,
                        h('div', { className: 'ow-label' }, t('pending')),
                        ...pchecks.map((p, k) => h('p', { key: k, className: 'ow-note' }, p.note)),
                      )
                    : null,
                  h(
                    'div',
                    null,
                    h('div', { className: 'ow-label' }, t('narrative')),
                    ...(narr.length > 0
                      ? narr.map((n, k) => h('p', { key: k, className: 'ow-note' }, `[${evLabel(t, nStates?.[k])}] ${n}`))
                      : [h('p', { key: 'none', className: 'ow-note' }, '—')]),
                  ),
                )
              })
            : [h(EmptyState, { key: 'empty-cands', text: t('noCandidates') })]),
          (res.excluded ?? []).length > 0
            ? h('p', { className: 'ow-note' }, `${t('excluded')}: ${(res.excluded ?? []).map((x) => `${cand(x)}←${x.ruleId}`).join(', ')}`)
            : null,
          h(Table, {
            columns: [
              { key: 'check', label: t('audit'), renderer: (_, i) => resAuditChecks[i].check },
              {
                key: 'status',
                label: t('status'),
                renderer: (_, i) => h(Tag, { text: resAuditChecks[i].closed ? t('passed') : t('failed'), tone: resAuditChecks[i].closed ? 'ok' : 'err' }),
              },
              { key: 'detail', label: t('info'), className: 'ow-mono', renderer: (_, i) => resAuditChecks[i].detail },
            ],
            rows: resAuditChecks.map((a) => ({ ...a })),
            rowKey: (_, i) => resAuditChecks[i].check,
            emptyRow: false,
          }),
        )
      : null,
    // 持久运行记录（S2.5 / W7b）：过滤（当前包/全部 + 场景 + runId 搜索）+ 分页 + 两轮对比 + 详情抽屉
    h('h4', { className: 'ow-h2' }, t('runRecords')),
    h(
      'div',
      { className: 'ow-row' },
      h(Button, {
        kind: runScope === 'current' ? 'primary' : 'ghost',
        'aria-pressed': runScope === 'current',
        onClick: () => {
          setRunScope('current')
          setRunPage(1)
        },
      }, t('runScopeCurrent')),
      h(Button, {
        kind: runScope === 'all' ? 'primary' : 'ghost',
        'aria-pressed': runScope === 'all',
        onClick: () => {
          setRunScope('all')
          setRunPage(1)
        },
      }, t('runScopeAll')),
      // 场景筛选：显式设置非默认样式类 className（避免新增默认 Select 动 J7 的 select 选择器全局下标）
      h(Select, {
        className: 'ow-ctx-sel',
        'aria-label': t('runFilterScenario'),
        value: runScenarioFilter,
        onChange: (e: { target: { value: string } }) => {
          setRunScenarioFilter(e.target.value)
          setRunPage(1)
        },
      },
        h('option', { key: 'ALL', value: 'ALL' }, t('runFilterAllScenarios')),
        ...scenarioOptions.map((sid) => h('option', { key: sid, value: sid }, sid)),
      ),
      h(Input, {
        placeholder: t('runSearchPh'),
        'aria-label': t('runSearchPh'),
        value: runQuery,
        onChange: (e: { target: { value: string } }) => {
          setRunQuery(e.target.value)
          setRunPage(1)
        },
      }),
      h('span', { className: 'ow-note' }, t('selHint')),
    ),
    h(
      'div',
      { className: 'ow-row' },
      h(Button,
        {
          kind: selA && selB && selA !== selB ? 'primary' : 'default',
          disabled: !!busy || !selA || !selB || selA === selB,
          onClick: doCompare,
        },
        busy === 'compare' ? t('busy') : t('compareBtn'),
      ),
      h(Button,
        {
          kind: 'ghost',
          'data-e2e': 'run-detail-open',
          disabled: !!busy || selARun === null,
          onClick: () => {
            setChain(null)
            setChainRunId('')
            setExportInfo('')
            setJudgeOut(null)
            setDetailOpen(true)
          },
        },
        t('runDetailBtn'),
      ),
      h(Button, { kind: 'ghost', disabled: !!busy, onClick: () => loadRuns() }, t('refresh')),
      h('span', { className: 'ow-note' }, `${t('runPagePrefix')} ${runSafePage} / ${runTotalPages}${t('runPageSuffix')} · ${t('runTotalLabel')} ${scopedRuns.length}${t('ovRunsUnit')}`),
      h(Button, { kind: 'ghost', disabled: runSafePage <= 1, onClick: () => setRunPage(runSafePage - 1) }, t('runPrevPage')),
      h(Button, { kind: 'ghost', disabled: runSafePage >= runTotalPages, onClick: () => setRunPage(runSafePage + 1) }, t('runNextPage')),
    ),
    // 对比结果前置（选 A/B 并点击对比后首屏可见）
    diffView(),
    runs.length === 0
      ? h(EmptyState, { text: t('empty') })
      : scopedRuns.length === 0
        ? h(EmptyState, { text: t('runFilterEmpty') })
        : h(Table, {
            columns: [
              {
                key: 'runA',
                label: 'A',
                renderer: (_, i) => h('input', {
                  type: 'checkbox', name: 'onto-run-a', 'aria-label': `A ${pagedRuns[i].runId}`, checked: selA === pagedRuns[i].runId,
                  onChange: () => setSelA(pagedRuns[i].runId),
                }),
              },
              {
                key: 'runB',
                label: 'B',
                renderer: (_, i) => h('input', {
                  type: 'checkbox', name: 'onto-run-b', 'aria-label': `B ${pagedRuns[i].runId}`, checked: selB === pagedRuns[i].runId,
                  onChange: () => setSelB(pagedRuns[i].runId),
                }),
              },
              { key: 'runId', label: 'runId', className: 'ow-mono', renderer: (_, i) => h('span', { className: 'ow-mono', title: pagedRuns[i].runId }, pagedRuns[i].runId.length > 14 ? `${pagedRuns[i].runId.slice(0, 13)}…` : pagedRuns[i].runId) },
              { key: 'scenario', label: t('scenario'), renderer: (_, i) => pagedRuns[i].scenarioId },
              { key: 'name', label: t('pkgVersionCol'), renderer: (_, i) => `${pagedRuns[i].package.name}@${pagedRuns[i].package.version}` },
              { key: 'digest', label: t('digest'), className: 'ow-mono', renderer: (_, i) => h('span', { className: 'ow-mono', title: pagedRuns[i].datasetDigest }, pagedRuns[i].datasetDigest.slice(0, 8)) },
              {
                key: 'audit',
                label: t('audit'),
                renderer: (_, i) => h(Tag, {
                  text: pagedRuns[i].auditPassed ? t('passed') : t('failed'),
                  tone: pagedRuns[i].auditPassed ? 'ok' : 'err',
                }),
              },
              { key: 'savedAt', label: t('savedAt'), renderer: (_, i) => h(TimeCell, { value: pagedRuns[i].savedAt }) },
            ],
            rows: pagedRuns.map((r) => ({ ...r })),
            rowKey: (_, i) => pagedRuns[i].runId,
          }),
    // 详情抽屉（W7b）：绑定 A 列 run——摘要 + 导出审计 + 治理链 + 金标判定（锚原样迁入）
    h(Drawer, {
      open: detailOpen && selARun !== null,
      onClose: () => setDetailOpen(false),
      title: t('runDetailTitle'),
      side: 'right',
    },
      selARun
        ? h(
            'div',
            { key: selARun.runId, style: { display: 'flex', flexDirection: 'column', gap: 12 } },
            // 摘要
            h(
              'div',
              { className: 'ow-row' },
              h('span', { className: 'ow-label' }, 'runId'),
              h(IdCell, { value: selARun.runId }),
              h(Tag, { text: selARun.auditPassed ? t('passed') : t('failed'), tone: selARun.auditPassed ? 'ok' : 'err' }),
              h('span', { className: 'ow-note' }, selARun.scenarioId),
              h('span', { className: 'ow-note ow-mono' }, `${selARun.package.name}@${selARun.package.version}`),
            ),
            h(
              'div',
              { className: 'ow-row' },
              h('span', { className: 'ow-label' }, t('digest')),
              h(IdCell, { value: selARun.datasetDigest }),
              h('span', { className: 'ow-label' }, t('savedAt')),
              h(TimeCell, { value: selARun.savedAt }),
            ),
            // 导出审计（locator 显示在抽屉内）
            h(
              'div',
              { className: 'ow-row' },
              h(Button, { kind: 'ghost', disabled: !!busy, onClick: () => doExportAudit(selARun.runId) }, t('exportAuditBtn')),
              exportInfo ? h('span', { className: 'ow-note ow-mono' }, `${t('locator')}: ${exportInfo}`) : null,
            ),
            // 治理链（reviewChain + chainView）
            h(
              'div',
              { className: 'ow-row' },
              h(Button, { kind: 'ghost', disabled: !!busy, onClick: () => doReviewChain(selARun.runId) }, t('reviewChainBtn')),
            ),
            ...chainView(),
            // 金标判定（数字链路 Web 面）：作用于 A 列 run；同金标同版本幂等不灌水 accuracy
            // 署名 = 宿主身份（wire 面 requireAuditHostId 绑定，不收自称/冒名）——无署名输入框
            h('h4', { className: 'ow-h2' }, t('goldenJudge')),
            h(
              'div',
              { className: 'ow-row', 'data-e2e': 'golden-judge-form' },
              h('span', { className: 'ow-note' }, t('goldenJudgeHint')),
              h(Input, {
                'aria-label': t('goldenId'),
                placeholder: t('goldenId'), value: goldenId,
                style: { maxWidth: '180px' },
                onChange: (e: { target: { value: string } }) => setGoldenId(e.target.value),
              }),
              h('span', { className: 'ow-note', 'data-e2e': 'golden-judge-by' }, t('judgeByHost')),
              h(Button, {
                kind: 'primary', 'data-e2e': 'golden-judge-btn',
                disabled: !!busy || !selA || goldenId.trim() === '',
                onClick: () =>
                  void (async () => {
                    setBusy('judge')
                    setError('')
                    setJudgeOut(null)
                    try {
                      const out = unwrap<{
                        result: { verdict: string; satisfied: boolean | null; expectation: string; reason: string; humanReviewRequired: boolean }
                        goldenSha256: string
                        skipped?: string
                      }>(await api!.judgeGolden({ runId: selA, goldenId: goldenId.trim() }))
                      setJudgeOut({ runId: selA, ...out })
                    } catch (e) {
                      setError(errText(e))
                    } finally {
                      setBusy('')
                    }
                  })(),
              }, busy === 'judge' ? t('busy') : t('judgeBtn')),
            ),
            ...judgeView(),
          )
        : null,
    ),
  )

  /** 金标判定回执（人审口径：humanReviewRequired 恒上墙；skipped=同金标同版本幂等不灌水）。 */
  function judgeView(): ReactNode[] {
    if (!judgeOut) return []
    const r = judgeOut as unknown as {
      runId: string
      goldenSha256: string
      skipped?: string
      result: { verdict: string; satisfied: boolean | null; expectation: string; reason: string; humanReviewRequired: boolean }
    }
    return [
      h(
        'div',
        { className: 'ow-note ow-mono', 'data-e2e': 'golden-judge-out' },
        h(Tag, {
          text: `${r.result.verdict}${r.result.satisfied === null ? ' —' : r.result.satisfied ? ' ✓' : ' ✗'}`,
          tone: r.result.satisfied === true ? 'ok' : r.result.satisfied === false ? 'err' : 'warn',
        }),
        ` ${r.runId} · ${r.result.expectation} · ${r.result.reason} · sha256=${r.goldenSha256.slice(0, 12)}`,
        r.skipped !== undefined ? ` · ${r.skipped}` : '',
        r.result.humanReviewRequired ? ' ' : '',
        r.result.humanReviewRequired ? h(Tag, { text: t('humanReview'), tone: 'warn' }) : null,
      ),
    ]
  }

  /** D 包治理链视图：复核决定 → 动作提案 → 动作台账（含批准摘要与外部回执）。 */
  function chainView(): ReactNode[] {
    if (!chain) return []
    const c = chain as unknown as {
      decisions: Array<{
        decisionId: string
        candidateIds: string[]
        reviewer: string
        decision: string
        reason?: string
        snapshotDigest: string
        ruleFingerprint: string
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
        approvalDigest: string
        externalRef?: string
      }>
    }
    const empty = c.decisions.length === 0 && c.proposals.length === 0 && c.actions.length === 0
    return [
      h('h4', { className: 'ow-h2' }, t('reviewChainTitle')),
      h('p', { className: 'ow-note ow-mono' }, chainRunId),
      empty ? h('p', { className: 'ow-note' }, t('chainEmpty')) : null,
      c.decisions.length > 0
        ? h(Table, {
            columns: [
              {
                key: 'decision',
                label: t('chainDecision'),
                renderer: (_, i) => h(Tag, { text: c.decisions[i].decision, tone: c.decisions[i].decision === 'approved' ? 'ok' : c.decisions[i].decision === 'returned' ? 'warn' : 'err' }),
              },
              { key: 'decisionId', label: t('chainDecisionId'), className: 'ow-mono', renderer: (_, i) => c.decisions[i].decisionId },
              { key: 'reason', label: t('chainReason'), renderer: (_, i) => c.decisions[i].reason ?? '—' },
              { key: 'candidates', label: t('chainCandidates'), className: 'ow-mono', renderer: (_, i) => c.decisions[i].candidateIds.join(', ') },
              { key: 'reviewer', label: t('chainReviewer'), className: 'ow-mono', renderer: (_, i) => c.decisions[i].reviewer },
              { key: 'snapshot', label: t('chainSnapshot'), className: 'ow-mono', renderer: (_, i) => `${c.decisions[i].snapshotDigest.slice(0, 8)} / ${c.decisions[i].ruleFingerprint.slice(0, 8)}` },
            ],
            rows: c.decisions.map((d) => ({ ...d })),
            rowKey: (_, i) => c.decisions[i].decisionId,
          })
        : null,
      c.proposals.length > 0
        ? h(Table, {
            columns: [
              { key: 'proposalId', label: t('chainProposal'), className: 'ow-mono', renderer: (_, i) => c.proposals[i].proposalId },
              { key: 'decisionId', label: t('chainDecisionId'), className: 'ow-mono', renderer: (_, i) => c.proposals[i].decisionId },
              { key: 'candidateId', label: t('chainCandidateId'), className: 'ow-mono', renderer: (_, i) => c.proposals[i].candidateId },
              { key: 'operationId', label: t('chainOperation'), className: 'ow-mono', renderer: (_, i) => c.proposals[i].operationId },
              { key: 'behObj', label: t('chainBehObject'), className: 'ow-mono', renderer: (_, i) => `${c.proposals[i].behaviorId} → ${c.proposals[i].objectRef}` },
              {
                key: 'status',
                label: t('chainStatus'),
                renderer: (_, i) => h(Tag, {
                  text: c.proposals[i].status,
                  tone: c.proposals[i].status === 'consumed' ? 'ok' : c.proposals[i].status === 'pending' ? 'warn' : undefined,
                }),
              },
            ],
            rows: c.proposals.map((p) => ({ ...p })),
            rowKey: (_, i) => c.proposals[i].proposalId,
          })
        : null,
      c.actions.length > 0
        ? h(Table, {
            columns: [
              { key: 'actionId', label: t('chainAction'), className: 'ow-mono', renderer: (_, i) => c.actions[i].actionId },
              { key: 'proposalId', label: t('chainProposalId'), className: 'ow-mono', renderer: (_, i) => c.actions[i].proposalId ?? '—' },
              {
                key: 'status',
                label: t('chainStatus'),
                renderer: (_, i) => h(Tag, {
                  text: c.actions[i].status,
                  tone: c.actions[i].status === 'succeeded' ? 'ok' : c.actions[i].status === 'executing' ? 'warn' : 'err',
                }),
              },
              { key: 'behObj', label: t('chainBehObject'), className: 'ow-mono', renderer: (_, i) => `${c.actions[i].behaviorId} → ${c.actions[i].objectRef}` },
              { key: 'externalRef', label: t('chainExternalRef'), className: 'ow-mono', renderer: (_, i) => c.actions[i].externalRef ?? '—' },
              { key: 'approval', label: t('chainApproval'), className: 'ow-mono', renderer: (_, i) => (c.actions[i].approvalDigest ? c.actions[i].approvalDigest.slice(0, 12) : '—') },
            ],
            rows: c.actions.map((a) => ({ ...a })),
            rowKey: (_, i) => c.actions[i].actionId,
          })
        : null,
    ].filter(Boolean) as ReactNode[]
  }

  function diffView(): ReactNode {
    if (!diff) return null
    const d = diff as unknown as {
      runIdA: string
      runIdB: string
      sameDataset: boolean
      auditPassedA: boolean
      auditPassedB: boolean
      // 评测槽（断链④ 数字链路透出）：缺字段 —，不补 0
      evalA: { steps: number | null; tokens: number | null; accuracy: { satisfied: number; answered: number; cannotAnswer: number; rate: number | null } | null; source?: string | null }
      evalB: { steps: number | null; tokens: number | null; accuracy: { satisfied: number; answered: number; cannotAnswer: number; rate: number | null } | null; source?: string | null }
      candidates: Array<{
        candidateId: string
        riskScoreA: number | null
        riskScoreB: number | null
        riskScoreDelta: number | null
        hitRuleIdsAdded: string[]
        hitRuleIdsRemoved: string[]
        pendingChecksAdded: string[]
        pendingChecksRemoved: string[]
        evidenceStatesA?: string[]
        evidenceStatesB?: string[]
      }>
      excludedAdded: Array<{ candidateId: string; ruleId: string }>
      excludedRemoved: Array<{ candidateId: string; ruleId: string }>
    }
    // 对比结论摘要（与业务页同一口径）：候选共有/仅 A/仅 B、规则增删、最大分数变化
    let candidatesA = 0
    let candidatesB = 0
    let both = 0
    let onlyA = 0
    let onlyB = 0
    let addedRules = 0
    let removedRules = 0
    let maxDelta: { id: string; delta: number } | null = null
    for (const c of d.candidates) {
      if (c.riskScoreA !== null) candidatesA++
      if (c.riskScoreB !== null) candidatesB++
      if (c.riskScoreA !== null && c.riskScoreB !== null) both++
      else if (c.riskScoreA !== null) onlyA++
      else onlyB++
      addedRules += c.hitRuleIdsAdded.length
      removedRules += c.hitRuleIdsRemoved.length
      if (c.riskScoreDelta !== null && (maxDelta === null || Math.abs(c.riskScoreDelta) > Math.abs(maxDelta.delta))) {
        maxDelta = { id: c.candidateId, delta: c.riskScoreDelta }
      }
    }
    const signed = (v: number): string => `${v > 0 ? '+' : ''}${fmt(v)}`
    const presenceOf = (c: { riskScoreA: number | null; riskScoreB: number | null }): 'both' | 'onlyA' | 'onlyB' =>
      c.riskScoreA !== null && c.riskScoreB !== null ? 'both' : c.riskScoreA !== null ? 'onlyA' : 'onlyB'
    // 评测槽行（数字链路真数）：steps/tokens/accuracy 两侧对照，缺如「—」。
    // 数字出处随行（防虚报对账）：measured=实测/self-reported=自报/mixed=混合，无数字不落。
    // 准确率两义分列：无判定（accuracy=null）→「—」；已判定但全缺数（rate=null）→「全部缺数(N)」
    const accPart = (a: { satisfied: number; answered: number; cannotAnswer: number; rate: number | null } | null): string =>
      a === null
        ? '—'
        : a.rate === null
          ? `${t('accAllMissing')}(${a.cannotAnswer})`
          : `${(a.rate * 100).toFixed(1)}% (${a.satisfied}/${a.answered})`
    const evalPart = (f: { steps: number | null; tokens: number | null; accuracy: { satisfied: number; answered: number; cannotAnswer: number; rate: number | null } | null; source?: string | null }): string =>
      t('cmpEvalLine')
        .replace('{steps}', String(f.steps ?? '—'))
        .replace('{tokens}', String(f.tokens ?? '—'))
        .replace('{acc}', accPart(f.accuracy))
      + (f.source == null ? '' : ` · ${t('evalSrc')}${f.source === 'measured' ? t('srcMeasured') : f.source === 'mixed' ? t('srcMixed') : t('srcSelf')}`)
    const evalEmpty =
      d.evalA.steps === null && d.evalA.tokens === null && d.evalA.accuracy === null
      && d.evalB.steps === null && d.evalB.tokens === null && d.evalB.accuracy === null
    return h(
      Card,
      { title: t('runCompareTitle') },
      // 对比视图头：保留原 diffTitle 文案（B 相对 A）+ 关闭按钮
      h(
        'div',
        { className: 'ow-row' },
        h('span', { className: 'ow-note' }, t('diffTitle')),
        h(Button, { kind: 'ghost', onClick: () => setDiff(null) }, t('runClose')),
      ),
      h(
        'div',
        { className: 'ow-row' },
        h(Tag, { text: `${t('cmpCompareLabel')}: ${d.runIdA} → ${d.runIdB}` }),
        h(Tag, { text: d.sameDataset ? t('cmpSameDataset') : t('cmpDifferentDataset'), tone: d.sameDataset ? 'ok' : 'warn' }),
        h(Tag, { text: d.auditPassedA ? t('cmpAuditA') : t('cmpAuditAFail'), tone: d.auditPassedA ? 'ok' : 'err' }),
        h(Tag, { text: d.auditPassedB ? t('cmpAuditB') : t('cmpAuditBFail'), tone: d.auditPassedB ? 'ok' : 'err' }),
        h(Tag, { text: t('humanReview'), tone: 'warn' }),
      ),
      h(
        'div',
        { className: 'ow-cmp-summary', 'data-e2e': 'compare-summary' },
        h(
          'p',
          { className: 'ow-cmp-lead', 'data-e2e': 'compare-conclusion' },
          t('cmpCandidates')
            .replace('{a}', String(candidatesA))
            .replace('{b}', String(candidatesB))
            .replace('{both}', String(both))
            .replace('{onlyA}', String(onlyA))
            .replace('{onlyB}', String(onlyB)),
        ),
        h(
          'p',
          { className: 'ow-note' },
          `${t('cmpRules').replace('{added}', String(addedRules)).replace('{removed}', String(removedRules))}`
            + ' · '
            + (maxDelta === null
              ? t('cmpNoMaxDelta')
              : t('cmpMaxDelta').replace('{id}', maxDelta.id).replace('{delta}', signed(maxDelta.delta))),
        ),
      ),
      // 评测槽（断链④）：accuracy/steps/token 随对比面上墙
      h('p', { className: 'ow-note', 'data-e2e': 'diff-eval' },
        evalEmpty ? t('cmpEvalEmpty') : `A：${evalPart(d.evalA)} → B：${evalPart(d.evalB)}`),
      h('div', { className: 'ow-cmp-scroll' },
      h(Table, {
        columns: [
          { key: 'candidateId', label: t('cmpCandidateCol'), renderer: (_, i) => h('span', { className: 'ow-mono' }, d.candidates[i].candidateId) },
          {
            key: 'scoreA',
            label: t('cmpAScoreCol'),
            className: 'ow-num',
            renderer: (_, i) => {
              const c = d.candidates[i]
              return c.riskScoreA === null ? t('cmpScoreMissing') : fmt(c.riskScoreA)
            },
          },
          {
            key: 'scoreB',
            label: t('cmpBScoreCol'),
            className: 'ow-num',
            renderer: (_, i) => {
              const c = d.candidates[i]
              return c.riskScoreB === null ? t('cmpScoreMissing') : fmt(c.riskScoreB)
            },
          },
          {
            key: 'delta',
            label: t('cmpDeltaCol'),
            className: 'ow-num',
            renderer: (_, i) => {
              const c = d.candidates[i]
              return c.riskScoreDelta === null ? '—' : signed(c.riskScoreDelta)
            },
          },
          {
            key: 'status',
            label: t('cmpStatusCol'),
            renderer: (_, i) => {
              const p = presenceOf(d.candidates[i])
              return h(Tag, {
                text: p === 'both' ? t('cmpBoth') : p === 'onlyA' ? t('cmpOnlyA') : t('cmpOnlyB'),
                tone: p === 'both' ? 'ok' : 'warn',
              })
            },
          },
          {
            key: 'hits',
            label: t('cmpRulesCol'),
            renderer: (_, i) => {
              const c = d.candidates[i]
              const lines = [
                ...c.hitRuleIdsAdded.map((x) => h('div', { key: `a-${x}`, className: 'ow-rule-added' }, t('cmpRuleAddedChip').replace('{rule}', x))),
                ...c.hitRuleIdsRemoved.map((x) => h('div', { key: `r-${x}`, className: 'ow-rule-removed' }, t('cmpRuleRemovedChip').replace('{rule}', x))),
              ]
              return lines.length > 0 ? lines : h('span', { className: 'ow-note' }, t('cmpRuleNone'))
            },
          },
          {
            key: 'evidenceStates',
            label: t('cmpEvidenceCol'),
            renderer: (_, i) => h('span', { className: 'ow-note' },
              `A: ${evStatesCell(t, d.candidates[i].evidenceStatesA)} → B: ${evStatesCell(t, d.candidates[i].evidenceStatesB)}`),
          },
        ],
        rows: d.candidates.map((c) => ({ ...c })),
        rowKey: (_, i) => d.candidates[i].candidateId,
        emptyRow: false,
      }),
      d.excludedAdded.length + d.excludedRemoved.length > 0
        ? h('div', { className: 'ow-note' },
            d.excludedAdded.length > 0
              ? h('div', null, t('cmpExcludedAdded').replace('{items}', d.excludedAdded.map((x) => `${x.candidateId}（${x.ruleId}）`).join('、')))
              : null,
            d.excludedRemoved.length > 0
              ? h('div', null, t('cmpExcludedRemoved').replace('{items}', d.excludedRemoved.map((x) => `${x.candidateId}（${x.ruleId}）`).join('、')))
              : null,
          )
        : null,
      ),
      !d.auditPassedA || !d.auditPassedB
        ? h('p', { className: 'ow-note', 'data-e2e': 'compare-audit-warn' }, t('cmpAuditWarnNote'))
        : null,
      h('p', { className: 'ow-note' }, t('cmpScoreScopeNote')),
      h('p', { className: 'ow-note', 'data-e2e': 'compare-legend' }, t('cmpLegend')),
    )
  }

  function cand(x: { candidateId: string }): string {
    return x.candidateId
  }
}
