import { h, useState, useEffect, useCallback, useMemo, useRef } from '../react'
import type { ReactNode } from '../types'
import type { Ctx } from '../types'
import { Tag, Row, Card, ErrorBanner, OkBanner, Loading, Field, PipelineView, TimeCell, IdCell } from '../ui'
import { unwrap, errText, fmt, fmtNum } from '../helpers'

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
  return states.map((s) => evLabel(t, s)).join('|') || t('evUnmarked')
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
          { className: 'ow-note', style: { border: '1px solid #c7d2fe', background: '#eef2ff', padding: '8px 10px', borderRadius: 6 } },
          `${t('trialBanner')}（${trialDraftIds.length}）`,
          h(
            'button',
            {
              className: 'ow-btn ghost',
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
      h('select', {
        className: 'ow-sel',
        value: scenarioId,
        onChange: (e: { target: { value: string } }) => setScenarioId(e.target.value),
      }, ...scenarios.map((s) => h('option', { key: s.id, value: s.id }, `${s.name} (${s.id})`))),
      h(
        'button',
        {
          className: 'ow-btn',
          disabled: !!busy || !scenarioId,
          onClick: () =>
            void (async () => {
              setBusy('run')
              setError('')
              try {
                const dataset = JSON.parse(datasetText) as unknown
                const out = unwrap<{ result: Record<string, unknown>; trialNotes?: string[] }>(
                  await api!.runScenario({
                    name: selected.name,
                    version: selected.version,
                    scenarioId,
                    dataset,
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
      h(
        'button',
        {
          className: 'ow-btn ghost',
          disabled: !!busy || !scenarioId,
          onClick: () =>
            void (async () => {
              setBusy('answerability')
              setError('')
              try {
                const dataset = JSON.parse(datasetText) as unknown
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
    h('div', { className: 'ow-label' }, t('dataset')),
    h('textarea', {
      className: 'ow-textarea',
      style: { minHeight: 140 },
      value: datasetText,
      onChange: (e: { target: { value: string } }) => setDatasetText(e.target.value),
    }),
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
            h('span', { className: 'ow-stat' },
              `${t('coverage')}: ${fmt(answerability.coverage)}（${answerability.satisfied}/${answerability.checked}，threshold ${fmtNum(answerability.threshold)}）`),
          ),
          answerability.requiredInputs.length > 0
            ? h('p', { className: 'ow-note' }, `${t('requiredInputs')}: ${answerability.requiredInputs.join('、')}`)
            : null,
          answerability.gaps.length > 0
            ? h(
                'table',
                { className: 'ow-table' },
                h('thead', null, h('tr', null,
                  h('th', null, 'kind'), h('th', null, 'name'), h('th', null, t('gaps')), h('th', null, t('suggestedAction')))),
                h('tbody', null, ...answerability.gaps.map((g, i) => {
                  const action = g.suggestedAction === 'clarify' ? t('actionClarify')
                    : g.suggestedAction === 'query-objects' ? t('actionQuery')
                    : g.suggestedAction === 'switch-scenario' ? t('actionSwitch')
                    : g.suggestedAction
                  return h('tr', { key: `ag-${i}` }, h('td', null, g.kind), h('td', null, g.name), h('td', null, g.detail), h('td', null, action))
                })),
              )
            : null,
        )
      : null,
    history.length > 0
      ? h(
          Row,
          { label: t('runHistory') },
          ...history.map((x) => {
            const isCurrent = viewHid ? viewHid === x.hid : x === history[0]
            return h('button', {
              key: x.hid,
              className: 'ow-btn ghost',
              style: isCurrent ? { outline: '2px solid var(--dsw-alias-brand,#3b6fd4)' } : undefined,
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
            h('span', { className: 'ow-stat' }, `review≤${String(res.reviewGate?.threshold ?? '')}: ${(res.reviewGate?.requireReviewFor ?? []).join(', ') || '—'}`),
          ),
          h(
            'table',
            { className: 'ow-table' },
            h('thead', null, h('tr', null,
              h('th', null, t('chainCandidateId')), h('th', null, t('riskScore')), h('th', null, t('hits')),
              h('th', null, t('evidenceChains')), h('th', null, t('pending')), h('th', null, t('narrative'))),
            ),
            h(
              'tbody',
              null,
              ...(res.candidates ?? []).map((c) =>
                h(
                  'tr',
                  { key: c.candidateId },
                  h('td', null, c.candidateId),
                  h('td', null, h(Tag, { text: fmt(c.riskScore), tone: c.riskScore >= 0.75 ? 'err' : undefined })),
                  h('td', { className: 'ow-mono' }, (c.hitRuleIds ?? []).join('\n') || '—'),
                  h('td', { className: 'ow-mono' }, (c.evidenceChains ?? []).map((e) => {
                    // 六证据态上墙（断链显式化）：每条证据链标证据态；缺标显式「未标注」不裸显
                    const s = (e as { evidenceState?: string }).evidenceState
                    return `[${evLabel(t, s)}] ${e.ruleId}: ${e.evidence}`
                  }).join('\n') || '—'),
                  h('td', { className: 'ow-mono' }, (c.pendingChecks ?? []).map((p) => p.note).join('\n') || '—'),
                  h('td', { className: 'ow-mono' }, (c.narrative ?? []).map((n, i) => {
                    const states = (c as { narrativeStates?: string[] }).narrativeStates
                    return `[${evLabel(t, states?.[i])}] ${n}`
                  }).join('\n')),
                ),
              ),
            ),
          ),
          (res.excluded ?? []).length > 0
            ? h('p', { className: 'ow-note' }, `${t('excluded')}: ${(res.excluded ?? []).map((x) => `${cand(x)}←${x.ruleId}`).join(', ')}`)
            : null,
          h(
            'table',
            { className: 'ow-table' },
            h('thead', null, h('tr', null, h('th', null, t('audit')), h('th', null, t('status')), h('th', null, t('info')))),
            h(
              'tbody',
              null,
              ...(res.audit?.checks ?? []).map((a) =>
                h(
                  'tr',
                  { key: a.check },
                  h('td', null, a.check),
                  h('td', null, h(Tag, { text: a.closed ? t('passed') : t('failed'), tone: a.closed ? 'ok' : 'err' })),
                  h('td', { className: 'ow-mono' }, a.detail),
                ),
              ),
            ),
          ),
        )
      : null,
    // 持久运行记录（S2.5）：列表 + 两轮对比 + 审计导出（只读薄视图）。
    h('h4', { className: 'ow-h2' }, t('runRecords')),
    h(
      'div',
      { className: 'ow-row' },
      h('span', { className: 'ow-note' }, t('selHint')),
      h(
        'button',
        {
          className: 'ow-btn',
          disabled: !!busy || !selA || !selB || selA === selB,
          onClick: () =>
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
            })(),
        },
        busy === 'compare' ? t('busy') : t('compareBtn'),
      ),
      h('button', { className: 'ow-btn ghost', disabled: !!busy, onClick: () => loadRuns() }, t('refresh')),
    ),
    runs.length > 0
      ? h(
          'table',
          { className: 'ow-table' },
          h(
            'thead',
            null,
            h('tr', null,
              h('th', null, 'A'), h('th', null, 'B'), h('th', null, 'runId'), h('th', null, t('scenario')),
              h('th', null, t('name')), h('th', null, t('digest')), h('th', null, t('audit')),
              h('th', null, t('savedAt')), h('th', null, t('actions'))),
          ),
          h(
            'tbody',
            null,
            ...runs.map((r) =>
              h(
                'tr',
                { key: r.runId },
                h('td', null, h('input', {
                  type: 'radio', name: 'onto-run-a', checked: selA === r.runId,
                  onChange: () => setSelA(r.runId),
                })),
                h('td', null, h('input', {
                  type: 'radio', name: 'onto-run-b', checked: selB === r.runId,
                  onChange: () => setSelB(r.runId),
                })),
                h('td', { className: 'ow-mono' }, h(IdCell, { value: r.runId })),
                h('td', null, r.scenarioId),
                h('td', null, `${r.package.name}@${r.package.version}`),
                h('td', { className: 'ow-mono' }, h(IdCell, { value: r.datasetDigest })),
                h('td', null, h(Tag, {
                  text: r.auditPassed ? t('passed') : t('failed'),
                  tone: r.auditPassed ? 'ok' : 'err',
                })),
                h('td', null, h(TimeCell, { value: r.savedAt })),
                h('td', null, h(
                  'button',
                  {
                    className: 'ow-btn ghost',
                    disabled: !!busy,
                    onClick: () =>
                      void (async () => {
                        setBusy('export')
                        setError('')
                        try {
                          const out = unwrap<{ locator: string; manifestLocator: string; chainLocator?: string }>(
                            await api!.exportAudit({ runId: r.runId }),
                          )
                          setExportInfo(
                            [out.locator, out.chainLocator, out.manifestLocator].filter(Boolean).join(' + '),
                          )
                        } catch (e) {
                          setError(errText(e))
                        } finally {
                          setBusy('')
                        }
                      })(),
                  },
                  t('exportAuditBtn'),
                ), h(
                  'button',
                  {
                    className: 'ow-btn ghost',
                    disabled: !!busy,
                    onClick: () =>
                      void (async () => {
                        setBusy('chain')
                        setError('')
                        try {
                          const out = unwrap<Record<string, unknown>>(
                            await api!.reviewChain({ runId: r.runId }),
                          )
                          setChain(out)
                          setChainRunId(r.runId)
                        } catch (e) {
                          setError(errText(e))
                        } finally {
                          setBusy('')
                        }
                      })(),
                  },
                  t('reviewChainBtn'),
                )),
              ),
            ),
          ),
        )
      : h('p', { className: 'ow-note' }, t('empty')),
    exportInfo
      ? h('p', { className: 'ow-note ow-mono' }, `${t('locator')}: ${exportInfo}`)
      : null,
    // 金标判定（数字链路 Web 面）：作用于 A 列 run；同金标同版本幂等不灌水 accuracy
    // 署名 = 宿主身份（wire 面 requireAuditHostId 绑定，不收自称/冒名）——无署名输入框
    h('h4', { className: 'ow-h2' }, t('goldenJudge')),
    h(
      'div',
      { className: 'ow-row', 'data-e2e': 'golden-judge-form' },
      h('span', { className: 'ow-note' }, t('goldenJudgeHint')),
      h('input', {
        className: 'ow-in', placeholder: t('goldenId'), value: goldenId,
        style: { maxWidth: '180px' },
        onChange: (e: { target: { value: string } }) => setGoldenId(e.target.value),
      }),
      h('span', { className: 'ow-note', 'data-e2e': 'golden-judge-by' }, t('judgeByHost')),
      h('button', {
        className: 'ow-btn primary', 'data-e2e': 'golden-judge-btn',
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
    ...diffView(),
    ...chainView(),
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
        ? h('table', { className: 'ow-table' },
            h('thead', null, h('tr', null,
              h('th', null, t('chainDecision')), h('th', null, t('chainDecisionId')), h('th', null, t('chainReason')),
              h('th', null, t('chainCandidates')), h('th', null, t('chainReviewer')), h('th', null, t('chainSnapshot')))),
            h('tbody', null, ...c.decisions.map((d) =>
              h('tr', { key: d.decisionId },
                h('td', null, h(Tag, { text: d.decision, tone: d.decision === 'approved' ? 'ok' : d.decision === 'returned' ? 'warn' : 'err' })),
                h('td', { className: 'ow-mono' }, d.decisionId),
                h('td', null, d.reason ?? '—'),
                h('td', { className: 'ow-mono' }, d.candidateIds.join(', ')),
                h('td', { className: 'ow-mono' }, d.reviewer),
                h('td', { className: 'ow-mono' }, `${d.snapshotDigest.slice(0, 8)} / ${d.ruleFingerprint.slice(0, 8)}`),
              ))))
        : null,
      c.proposals.length > 0
        ? h('table', { className: 'ow-table' },
            h('thead', null, h('tr', null,
              h('th', null, t('chainProposal')), h('th', null, t('chainDecisionId')), h('th', null, t('chainCandidateId')),
              h('th', null, t('chainOperation')), h('th', null, t('chainBehObject')), h('th', null, t('chainStatus')))),
            h('tbody', null, ...c.proposals.map((p) =>
              h('tr', { key: p.proposalId },
                h('td', { className: 'ow-mono' }, p.proposalId),
                h('td', { className: 'ow-mono' }, p.decisionId),
                h('td', { className: 'ow-mono' }, p.candidateId),
                h('td', { className: 'ow-mono' }, p.operationId),
                h('td', { className: 'ow-mono' }, `${p.behaviorId} → ${p.objectRef}`),
                h('td', null, h(Tag, {
                  text: p.status,
                  tone: p.status === 'consumed' ? 'ok' : p.status === 'pending' ? 'warn' : undefined,
                })),
              ))))
        : null,
      c.actions.length > 0
        ? h('table', { className: 'ow-table' },
            h('thead', null, h('tr', null,
              h('th', null, t('chainAction')), h('th', null, t('chainProposalId')), h('th', null, t('chainStatus')),
              h('th', null, t('chainBehObject')), h('th', null, t('chainExternalRef')), h('th', null, t('chainApproval')))),
            h('tbody', null, ...c.actions.map((a) =>
              h('tr', { key: a.actionId },
                h('td', { className: 'ow-mono' }, a.actionId),
                h('td', { className: 'ow-mono' }, a.proposalId ?? '—'),
                h('td', null, h(Tag, {
                  text: a.status,
                  tone: a.status === 'succeeded' ? 'ok' : a.status === 'executing' ? 'warn' : 'err',
                })),
                h('td', { className: 'ow-mono' }, `${a.behaviorId} → ${a.objectRef}`),
                h('td', { className: 'ow-mono' }, a.externalRef ?? '—'),
                h('td', { className: 'ow-mono' }, a.approvalDigest ? a.approvalDigest.slice(0, 12) : '—'),
              ))))
        : null,
    ].filter(Boolean) as ReactNode[]
  }

  function diffView(): ReactNode[] {
    if (!diff) return []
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
    // 评测槽行（数字链路真数）：steps/tokens/accuracy 两侧对照，缺如「—」。
    // 数字出处随行（防虚报对账）：measured=实测/self-reported=自报/mixed=混合，无数字不落。
    // 准确率两义分列：无判定（accuracy=null）→「—」；已判定但全缺数（rate=null）→「全部缺数(N)」
    const accPart = (a: { satisfied: number; answered: number; cannotAnswer: number; rate: number | null } | null): string =>
      a === null
        ? '—'
        : a.rate === null
          ? `${t('accAllMissing')}(${a.cannotAnswer})`
          : `${(a.rate * 100).toFixed(1)}% (${a.satisfied}/${a.answered})`
    const evalLine = (f: { steps: number | null; tokens: number | null; accuracy: { satisfied: number; answered: number; cannotAnswer: number; rate: number | null } | null; source?: string | null }): string =>
      `steps ${f.steps ?? '—'} · tokens ${f.tokens ?? '—'} · acc ${accPart(f.accuracy)}`
      + (f.source == null ? '' : ` · ${t('evalSrc')}${f.source === 'measured' ? t('srcMeasured') : f.source === 'mixed' ? t('srcMixed') : t('srcSelf')}`)
    return [
      h('h4', { className: 'ow-h2' }, t('diffTitle')),
      h(
        'div',
        { className: 'ow-row' },
        h(Tag, { text: `${d.runIdA} → ${d.runIdB}` }),
        h(Tag, {
          text: `${t('sameDataset')}: ${d.sameDataset ? t('passed') : t('failed')}`,
          tone: d.sameDataset ? 'ok' : 'err',
        }),
        h(Tag, { text: `A ${d.auditPassedA ? t('passed') : t('failed')}`, tone: d.auditPassedA ? 'ok' : 'err' }),
        h(Tag, { text: `B ${d.auditPassedB ? t('passed') : t('failed')}`, tone: d.auditPassedB ? 'ok' : 'err' }),
        h(Tag, { text: t('humanReview'), tone: 'warn' }),
      ),
      // 评测槽（断链④）：accuracy/steps/token 随对比面上墙
      h('p', { className: 'ow-note ow-mono', 'data-e2e': 'diff-eval' },
        `A [${evalLine(d.evalA)}] → B [${evalLine(d.evalB)}]`),
      h(
        'table',
        { className: 'ow-table' },
        h('thead', null, h('tr', null,
          h('th', null, t('chainCandidateId')), h('th', null, t('scoreAB')), h('th', null, t('hits')), h('th', null, t('pending')),
          h('th', null, t('evidenceStates')))),
        h(
          'tbody',
          null,
          ...d.candidates.map((c) =>
            h(
              'tr',
              { key: c.candidateId },
              h('td', null, c.candidateId),
              h('td', { className: 'ow-mono' },
                `${c.riskScoreA === null ? '—' : fmt(c.riskScoreA)} → ${c.riskScoreB === null ? '—' : fmt(c.riskScoreB)}${c.riskScoreDelta === null ? '' : ` (Δ=${fmt(c.riskScoreDelta)})`}`),
              h('td', { className: 'ow-mono' },
                [...c.hitRuleIdsAdded.map((x) => `+${x}`), ...c.hitRuleIdsRemoved.map((x) => `-${x}`)].join('\n') || '—'),
              h('td', { className: 'ow-mono' },
                [...c.pendingChecksAdded.map((x) => `+${x}`), ...c.pendingChecksRemoved.map((x) => `-${x}`)].join('\n') || '—'),
              // 六证据态（断链④）：两侧证据链证据态对照（本地化；缺席侧 —，未标注显式）
              h('td', { className: 'ow-mono' },
                `${evStatesCell(t, c.evidenceStatesA)} → ${evStatesCell(t, c.evidenceStatesB)}`),
            ),
          ),
        ),
      ),
      d.excludedAdded.length + d.excludedRemoved.length > 0
        ? h('p', { className: 'ow-note' },
            `${t('excluded')}: ${[
              ...d.excludedAdded.map((x) => `+${x.candidateId}←${x.ruleId}`),
              ...d.excludedRemoved.map((x) => `-${x.candidateId}←${x.ruleId}`),
            ].join(', ')}`)
        : null,
    ]
  }

  function cand(x: { candidateId: string }): string {
    return x.candidateId
  }
}
