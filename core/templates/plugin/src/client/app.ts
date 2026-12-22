import { h, useState, useEffect, setReact } from './react'
import type { ReactNode, Ctx, PluginModule } from './types'
import { zh, en } from './locale'
import { Button, EmptyState } from './ui'
import { installT } from './ui/i18n'
import { fmtNum } from './ui/helpers'
import { CSS } from './styles'
import {
  createDiffToolView, createReportToolView, ComparePanel, ReportSurface, reportTextSummary,
  evidenceStateTag,
} from './report'
import { buildDefaultReportSurface, validateReportSurface } from '@dsh-onto/core/surface'
import { diffViewOf, type RunDiffView } from '@dsh-onto/core/diffview'
import type { RunReport } from '@dsh-onto/core/report'
import type { ReportPage } from '@dsh-onto/core/reportpage'
import type { UiMapAttr, UiMapBehavior } from '@dsh-onto/core'
import { UI_MAP } from '../uimap'

const NS = '__NS__'
const PANEL_ID = '__PANEL_ID__'
const PKG_NAME = '__PKG_NAME__'
const PKG_VERSION = '__PKG_VERSION__'
const DEFAULT_SCENARIO = '__SCENARIO_ID__'
/** 生成期默认源 id（部署 env 登记可不在 source-configs.json；标注 string 防 token 替换后字面量窄化）。 */
const SOURCE_ID: string = '__SOURCE_ID__'
/** 数据通道：connector = sourceId 取数；dataset = 运行页内联 JSON（纯内容包）。 */
const DATA_MODE: string = '__DATA_MODE__'
const FIRST_BEHAVIOR_ID = Object.keys(UI_MAP.behaviors)[0] ?? ''
const FIRST_OBJECT_TYPE = Object.keys(UI_MAP.objects)[0] ?? ''
const BEHAVIOR_OPTIONS = Object.entries(UI_MAP.behaviors).map(([id, b]) => ({ id, name: b.name ?? id }))
const FIELD_LABEL_KEY: Record<string, string> = {
  binRef: 'fieldBinRef',
  dueDate: 'fieldDueDate',
  budgetAmount: 'fieldBudgetAmount',
  urgent: 'fieldUrgent',
  note: 'fieldNote',
}
function fieldLabelOf(t: (k: string) => string, name: string): string {
  const key = FIELD_LABEL_KEY[name]
  return key === undefined ? name : t(key)
}
function fmtPayloadValue(t: (k: string) => string, v: unknown): string {
  if (typeof v === 'boolean') return v ? t('boolYes') : t('boolNo')
  if (v === null || v === undefined) return '—'
  if (typeof v === 'object') return JSON.stringify(v)
  if (typeof v === 'string' && v.startsWith('OBJ-') && v.includes(':')) return objectDisplayOf(v)
  return String(v)
}

function unwrap<T>(result: unknown): T {
  if (result && typeof result === 'object' && 'ok' in (result as Record<string, unknown>)) {
    const r = result as {
      ok: boolean
      value?: T
      error?: { message: string; code?: string; details?: { origCode?: string } }
    }
    if (r.ok) return r.value as T
    const code = r.error?.details?.origCode ?? r.error?.code
    const msg = r.error?.message ?? 'remote error'
    throw new Error(code ? `${code}: ${msg}` : msg)
  }
  return result as T
}

function errText(e: unknown): string {
  if (e && typeof e === 'object') {
    const anyE = e as { code?: string; details?: { origCode?: string }; message?: string }
    const code = anyE.details?.origCode ?? anyE.code
    const msg = anyE.message ?? String(e)
    if (code && !msg.startsWith(code)) return `${code}: ${msg}`
    return msg
  }
  return String(e)
}

/** outcome 原 token → locale key（展示本地化；提交值仍传原 token）。 */
const OUTCOME_KEY: Record<string, string> = {
  success: 'outcomeSuccess',
  partial: 'outcomePartial',
  failure: 'outcomeFailure',
  'pending-human': 'outcomePendingHuman',
}

function outcomeText(t: (k: string) => string, token: string): string {
  const key = OUTCOME_KEY[token]
  return key === undefined ? token : t(key)
}

/* ── 六证据态标签（吸收清单 P2）：证据链行/叙述行前缀显式，缺标不冒充——
 *   单点口径在 report.ts evidenceStateTag（对比格 evidenceStatesCell 同键表）。 ── */

/* ── 决定路径（outcomes 消费，OMF §6.5）：批准/驳回/退回/提交按 UI_MAP 声明生成 ── */

interface DecisionPath {
  token: string
  value: 'approved' | 'rejected' | 'returned' | 'submitted'
  key: string
  cls: string
}

const DECISION_PATHS: DecisionPath[] = [
  { token: 'APPROVE', value: 'approved', key: 'decisionApprove', cls: 'txri-primary' },
  { token: 'REJECT', value: 'rejected', key: 'decisionReject', cls: 'txri-danger' },
  { token: 'RETURN', value: 'returned', key: 'decisionReturn', cls: 'txri-primary' },
  { token: 'SUBMIT', value: 'submitted', key: 'decisionSubmit', cls: 'txri-primary' },
]

/** 决定路径按钮面：UI_MAP.behaviors[..].approval.outcomes 消费；缺省/未知 → 三路径全量（向后兼容）。 */
function decisionPaths(): DecisionPath[] {
  const full = DECISION_PATHS.filter((p) => p.token !== 'SUBMIT')
  const declared = Object.values(UI_MAP.behaviors)
    .map((b): string[] | undefined => b.approval?.outcomes)
    .find((o) => Array.isArray(o) && o.length > 0)
  if (declared === undefined) return full
  const paths = declared
    .map((token) => DECISION_PATHS.find((p) => p.token === token))
    .filter((p): p is DecisionPath => p !== undefined)
  return paths.length > 0 ? paths : full
}

/* ── 认证状态条（P0-3 元素认证上墙）：wire certificationSummary 单点口径，宽松形状 ── */

interface CertSummary {
  status: string
  certified: number
  total: number
  elements: Array<{ id: string; status: string; by?: string; at?: string }>
}

interface ScenarioRow {
  id: string
  name: string
  goal: string
  /** 随包默认报表页契约（O3 预置；缺省无 = 用 buildDefaultReportSurface）。 */
  reportSurface?: unknown
  /** 场景是否声明 prep.expand（可收 seedIds）；补数种子预填据此门控。 */
  hasExpand?: boolean
}

/** 受控数据源摘要（listSourceConfigs；部署 env 登记的默认源可不在表内）。 */
interface SourceRow {
  sourceId: string
  sourceKind?: 'simulated' | 'formal'
  registeredAt?: string
}

function statusTone(s: string | undefined): 'ok' | 'warn' | 'err' | undefined {
  if (s === 'verified' || s === 'conformant') return 'ok'
  if (s === 'conditional' || s === 'pending') return 'warn'
  if (s === 'insufficient' || s === 'non-conformant') return 'err'
  if (s === 'unverified') return 'warn'
  return undefined
}

function dataStatusText(t: (k: string) => string, status: string): string {
  if (status === 'verified') return t('dsVerified')
  if (status === 'insufficient') return t('dsInsufficient')
  if (status === 'unverified') return t('dsUnverified')
  if (status === 'conditional') return t('dsConditional')
  return status
}

function dataStatusShortText(t: (k: string) => string, status: string | undefined): string {
  if (status === undefined) return t('dsUnverified')
  if (status === 'verified') return t('dsVerified')
  if (status === 'insufficient') return t('dsInsufficient')
  if (status === 'unverified') return t('dsUnverified')
  if (status === 'conditional') return t('dsConditional')
  return status
}

function contractStatusText(t: (k: string) => string, status: string): string {
  const key = status === 'conformant' ? 'csConformant' : status === 'non-conformant' ? 'csNonConformant' : ''
  return key === '' ? status : t(key)
}

function reviewStatusDisplay(t: (k: string) => string, r: RunRow): { text: string; tone: 'ok' | 'warn' | 'err' | undefined } {
  const total = r.candidateCount ?? 0
  const vals = Object.values(r.candidateReviews ?? {})
  const approvedN = vals.filter((v) => v === 'approved').length
  const decidedN = vals.filter((v) => v !== 'pending').length
  if (total > 0 && r.reviewStatus === 'approved' && approvedN < total) {
    return {
      text: t('partialApproved').replace('{a}', String(approvedN)).replace('{total}', String(total)),
      tone: 'warn',
    }
  }
  if (total > 0 && r.reviewStatus !== 'pending' && decidedN > 0 && decidedN < total) {
    return { text: `${t(r.reviewStatus)}（${decidedN}/${total}）`, tone: reviewTone(r.reviewStatus) }
  }
  return { text: t(r.reviewStatus), tone: reviewTone(r.reviewStatus) }
}

function candidateStatusMap(t: (k: string) => string, chain: ChainData | null, detail: RunDetail | null): Record<string, string> {
  const map: Record<string, string> = {}
  for (const c of detail?.record.result.candidates ?? []) map[c.candidateId] = t('pending')
  if (!chain) return map
  for (const d of chain.decisions) {
    for (const cid of d.candidateIds) {
      map[cid] = decisionTextOf(t, d.decision)
    }
  }
  return map
}

function decisionTextOf(t: (k: string) => string, token: string): string {
  const key = token === 'approved' ? 'approved' : token === 'rejected' ? 'rejected' : token === 'returned' ? 'returned' : token === 'pending' ? 'pending' : ''
  return key === '' ? token : t(key)
}

function sampleDatasetText(): string {
  const firstType = Object.keys(UI_MAP.objects)[0] ?? ''
  if (firstType === '') return JSON.stringify({ objects: [], relations: [], behaviors: [], candidates: [] }, null, 2)
  return JSON.stringify({
    objects: [{ id: 'SAMPLE-01', type: firstType, attrs: {} }],
    relations: [],
    behaviors: [],
    candidates: [{ candidateId: 'CAND-SAMPLE-01', objectRef: 'SAMPLE-01', features: {}, tags: [] }],
  }, null, 2)
}

function RunPanel(props: { t: (k: string) => string; ctx: Ctx; prefill?: RunPrefill | null; onRan?: () => void }) {
  const { t, ctx } = props
  const api = ctx.remote['ontoRuntime']
  const [scenarios, setScenarios] = useState<ScenarioRow[]>([])
  const [scenarioId, setScenarioId] = useState(DEFAULT_SCENARIO)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [report, setReport] = useState<RunReport | null>(null)
  // surface 同源解析结果（issue #33 缺口5）：wire getRunReport 携带（与对话 show_run_report 同源回退链）
  const [resolved, setResolved] = useState<{
    surface: import('@dsh-onto/core/surface').A2uiSurfaceMessage
    surfaceSource: string
    surfaceNotes: string[]
  } | null>(null)
  const [datasetText, setDatasetText] = useState('')
  // 双通道（issue #30 WP-B）：dataset=探索（内联）；source=正式（受控数据源，互斥口径）
  const [channel, setChannel] = useState<'dataset' | 'source'>(DATA_MODE === 'dataset' ? 'dataset' : 'source')
  const [sourceId, setSourceId] = useState(SOURCE_ID)
  const [sources, setSources] = useState<SourceRow[]>([])
  const [dataTrust, setDataTrust] = useState<{ provenance: string; verified: boolean; note: string } | null>(null)
  // 种子扩图运行（与 Agent run_scenario 同参；场景须声明 prep.expand）
  const [seedIdsText, setSeedIdsText] = useState('')
  // 补数关联（issue #33 缺口1）：复核面「补数重算」预填 —— 重算 run 关联原 run
  const [refillsRunId, setRefillsRunId] = useState('')
  const [refillHint, setRefillHint] = useState('')
  // 补数种子暂存（issue #33 修复）：待场景清单就绪后按 hasExpand 门控应用（无 expand 声明不预填 seedIds）
  const [seedPrefill, setSeedPrefill] = useState<{ seedIds?: string; scenarioId?: string } | null>(null)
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

  // 预填应用（nonce 触发，同载荷重复点击也生效）
  useEffect(() => {
    const p = props.prefill
    if (!p) return
    if (p.scenarioId !== undefined && p.scenarioId !== '') setScenarioId(p.scenarioId)
    // 种子先清空、暂存；场景未声明 prep.expand 时后端会拒 seedIds——待清单就绪后门控再填
    setSeedIdsText('')
    setSeedPrefill({
      ...(p.seedIds !== undefined ? { seedIds: p.seedIds } : {}),
      ...(p.scenarioId !== undefined ? { scenarioId: p.scenarioId } : {}),
    })
    setRefillsRunId(p.refillsRunId ?? '')
    setRefillHint(p.missingHint ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.prefill?.nonce])

  // 场景清单就绪后按 hasExpand 门控应用补数种子（仅声明 prep.expand 的场景可收 seedIds）
  useEffect(() => {
    if (seedPrefill === null || scenarios.length === 0) return
    const target = seedPrefill.scenarioId !== undefined && seedPrefill.scenarioId !== '' ? seedPrefill.scenarioId : scenarioId
    const canSeed = scenarios.find((s) => s.id === target)?.hasExpand === true
    if (canSeed && seedPrefill.seedIds !== undefined && seedPrefill.seedIds !== '') {
      setSeedIdsText(seedPrefill.seedIds)
    }
    setSeedPrefill(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedPrefill, scenarios])

  useEffect(() => {
    if (!api) return
    void (async () => {
      setError('')
      try {
        const out = unwrap<{ scenarios: ScenarioRow[] }>(
          await api.listScenarios({ name: PKG_NAME, version: PKG_VERSION }),
        )
        const list = out.scenarios ?? []
        setScenarios(list)
        if (list.length > 0 && !list.some((s) => s.id === scenarioId)) {
          setScenarioId(list.find((s) => s.id === DEFAULT_SCENARIO)?.id ?? list[0].id)
        }
      } catch (e) {
        setError(errText(e))
      }
    })()
    void (async () => {
      try {
        const out = unwrap<{ sources: SourceRow[] }>(
          await api.listSourceConfigs({ name: PKG_NAME, version: PKG_VERSION }),
        )
        const list = [...(out.sources ?? [])]
        // 生成期默认源（部署 env 登记可不在 source-configs.json）保底可选
        if (SOURCE_ID !== '' && !list.some((s) => s.sourceId === SOURCE_ID)) {
          list.unshift({ sourceId: SOURCE_ID })
        }
        setSources(list)
        if (list.length > 0 && !list.some((s) => s.sourceId === sourceId)) {
          setSourceId(list[0].sourceId)
        }
      } catch {
        // 选源面加载失败不堵运行区；通道切到正式时下拉为空并提示
        setSources(SOURCE_ID !== '' ? [{ sourceId: SOURCE_ID }] : [])
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!api) {
    return h('div', { className: 'txri-gov' }, h('p', { className: 'txri-err' }, 'remote.ontoRuntime missing'))
  }

  const run = () => {
    void (async () => {
      setError('')
      setBusy('run')
      setReport(null)
      setResolved(null)
      setDataTrust(null)
      try {
        let dataset: unknown
        if (channel === 'dataset') {
          if (datasetText.trim() === '') throw new Error(t('datasetRequired'))
          try {
            dataset = JSON.parse(datasetText)
          } catch {
            throw new Error(t('datasetInvalid'))
          }
        } else if (sourceId === '') {
          throw new Error(t('sourceRequired'))
        }
        // 种子仅在场景声明 prep.expand 时可应用；否则后端会拒——给前端明确提示（不静默丢、不裸抛后端码）
        const scenHasExpand = scenarios.find((s) => s.id === scenarioId)?.hasExpand === true
        if (seedIdsText.trim() !== '' && !scenHasExpand) {
          throw new Error(t('seedNoExpand'))
        }
        const out = unwrap<{ result: { runId: string; dataTrust?: { provenance: string; verified: boolean; note: string } } }>(
          await api.runScenario({
            name: PKG_NAME,
            version: PKG_VERSION,
            scenarioId,
            // sourceId（正式）与 dataset（探索）互斥——服务端同口径校验
            ...(channel === 'dataset' ? { dataset } : { sourceId }),
            // 正式（受控源）通道按 formal 可信口径（缺依据→insufficient）；探索通道 explore 降级轴
            analysisMode: channel === 'source' ? 'formal' : 'explore',
            // 种子扩图（Agent run_scenario 同参）：逗号分隔；场景须声明 prep.expand
            ...(seedIdsText.trim() !== ''
              ? { seedIds: seedIdsText.split(',').map((s) => s.trim()).filter(Boolean) }
              : {}),
            // 补数关联（issue #33 缺口1）：本次系对原 run 缺数补数后的重算——台账层关联可对比
            ...(refillsRunId.trim() !== '' ? { refillsRunId: refillsRunId.trim() } : {}),
          }),
        )
        props.onRan?.()
        setDataTrust(out.result.dataTrust ?? null)
        // 固定页与对话报表共用 getRunReport 同一投影（chat-run-report S2.5）
        const rep = unwrap<{
          report: RunReport
          surface?: import('@dsh-onto/core/surface').A2uiSurfaceMessage
          surfaceSource?: string
          surfaceNotes?: string[]
        }>(
          await api.getRunReport({ runId: out.result.runId }),
        )
        setReport(rep.report)
        if (rep.surface !== undefined) {
          setResolved({
            surface: rep.surface,
            surfaceSource: rep.surfaceSource ?? '',
            surfaceNotes: rep.surfaceNotes ?? [],
          })
        }
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  // 答前可答性预检（P0-1）：只读预检出缺口与建议动作，可答再进 pipeline（dataset 通道带数判定）
  const precheck = () => {
    void (async () => {
      setError('')
      setBusy('answerability')
      try {
        let dataset: unknown
        if (channel === 'dataset') {
          if (datasetText.trim() === '') throw new Error(t('datasetRequired'))
          try {
            dataset = JSON.parse(datasetText)
          } catch {
            throw new Error(t('datasetInvalid'))
          }
        }
        setAnswerability(unwrap<{
          answerable: boolean
          threshold: number
          coverage: number
          checked: number
          satisfied: number
          requiredInputs: string[]
          gaps: Array<{ kind: string; name: string; detail: string; suggestedAction: string }>
        }>(
          await api.checkAnswerable({
            name: PKG_NAME,
            version: PKG_VERSION,
            scenarioId,
            ...(channel === 'dataset' ? { dataset } : {}),
          }),
        ))
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  const resultView = (): ReactNode[] => {
    if (!report) {
      return [
        h(
          'div',
          { key: 'e', className: 'txri-empty-guide' },
          h('div', { className: 'txri-empty-icon', 'aria-hidden': true }, '◎'),
          h('h4', null, t('emptyGuideTitle')),
          h('p', { className: 'txri-note' }, t('resultEmpty')),
          h('ol', { className: 'txri-empty-steps' },
            h('li', null, t('emptyGuide1')),
            h('li', null, t('emptyGuide2')),
            h('li', null, t('emptyGuide3')),
          ),
          h('p', { className: 'txri-empty-outcome' }, t('emptyOutcome')),
        ),
      ]
    }
    // surface 同源回退链（issue #33 缺口5）：优先 wire getRunReport 解析结果（随包 reportSurface
    // → 工作区沉淀页 → 默认模板，与对话 show_run_report 同源）；旧后端无 surface 字段时
    // 回退本地随包 preset → 默认模板。
    const presetSurface = scenarios.find((s) => s.id === scenarioId)?.reportSurface
    const presetOk = presetSurface !== undefined && validateReportSurface(presetSurface).ok
    const useSurface =
      resolved !== null
        ? resolved.surface
        : presetSurface !== undefined && presetOk
          ? (presetSurface as import('@dsh-onto/core/surface').A2uiSurfaceMessage)
          : buildDefaultReportSurface()
    return [
      h(
        'p',
        { key: 'rid', className: 'txri-note txri-mono' },
        `${t('runId')}: ${report.runRef.runId}`,
        report.runRef.datasetDigest
          ? h(
              'span',
              { key: 'fp', title: report.runRef.datasetDigest },
              ` · ${t('datasetFp')}: ${report.runRef.datasetDigest.slice(0, 12)}…`,
            )
          : null,
      ),
      // 缺口1：补数关联溯源（refillsRunId 有则展示；页面与对话报表同源字段）
      report.runRef.refillsRunId !== undefined
        ? h('p', { key: 'rfs', className: 'txri-note txri-mono' }, `${t('refillsRun')}: ${report.runRef.refillsRunId}`)
        : null,
      h(
        'div',
        { key: 'meta', className: 'txri-bar txri-result-meta' },
        report.summary.dataStatus !== undefined
          ? h('span', { className: `tag ${statusTone(report.summary.dataStatus) ?? ''}` }, `${t('dataStatus')}: ${dataStatusText(t, report.summary.dataStatus)}`)
          : null,
        report.summary.contractStatus !== undefined
          ? h('span', { className: `tag ${statusTone(report.summary.contractStatus) ?? ''}` }, `${t('contractStatus')}: ${contractStatusText(t, report.summary.contractStatus)}`)
          : null,
        h('span', { className: `tag ${report.summary.auditPassed ? 'ok' : 'err'}` }, `${t('audit')}: ${report.summary.auditPassed ? t('auditPass') : t('auditFail')}`),
        h('span', { className: 'tag human' }, t('humanReview')),
      ),
      ...(report.summary.dataStatus === 'insufficient'
        ? [h('div', { key: 'statusnote', className: 'txri-warnbox', 'data-e2e': 'result-status-note' }, t('insufficientBox'))]
        : report.summary.contractStatus === 'non-conformant'
          ? [h('div', { key: 'statusnote', className: 'txri-warnbox', 'data-e2e': 'result-status-note' }, t('contractBox'))]
          : []),
      // 回退留痕（内部审计保留在 wire surfaceNotes；业务面只显示一句友好说明）
      ...(resolved !== null
        ? (resolved.surfaceSource === 'default'
            ? [h('p', { key: 'bsdefault', className: 'txri-note' }, t('reportDefaultNote'))]
            : [])
        : presetSurface !== undefined && !presetOk
          ? [h('p', { key: 'bs', className: 'txri-note' }, t('reportBadSurface'))]
          : []),
      h(ReportSurface, {
        key: 'rs',
        surface: useSurface,
        report,
        t,
        navigate: () => {},
      }),
    ]
  }

  return h(
    'div',
    { className: 'txri-gov' },
    h('span', { className: 'txri-sr' }, 'humanReviewRequired=true'),
    error ? h('p', { className: 'txri-err' }, `${t('error')}: ${error}`) : null,
    h(
      'div',
      { className: 'txri-bar txri-controlbar' },
      h('label', null, `${t('scenario')}: `),
      h(
        'select',
        {
          value: scenarioId,
          disabled: busy !== '',
          onChange: (e: { target: { value: string } }) => setScenarioId(e.target.value),
        },
        ...scenarios.map((s) => h('option', { key: s.id, value: s.id }, `${s.id} — ${s.name}`)),
      ),
      h('span', { className: 'txri-note' }, `${t('channel')}:`),
      h(Button,
        {
          type: 'button',
          className: channel === 'dataset' ? 'txri-segbtn on' : 'txri-segbtn',
          disabled: busy !== '',
          onClick: () => setChannel('dataset'),
        },
        t('channelExplore'),
      ),
      h(Button,
        {
          type: 'button',
          className: channel === 'source' ? 'txri-segbtn on' : 'txri-segbtn',
          disabled: busy !== '',
          onClick: () => setChannel('source'),
        },
        t('channelFormal'),
      ),
      channel === 'source'
        ? sources.length > 0
          ? h(
              'select',
              {
                value: sourceId,
                disabled: busy !== '',
                onChange: (e: { target: { value: string } }) => setSourceId(e.target.value),
              },
              ...sources.map((s) =>
                h(
                  'option',
                  { key: s.sourceId, value: s.sourceId },
                  s.sourceKind ? `${s.sourceId} · ${s.sourceKind}` : s.sourceId,
                ),
              ),
            )
          : h('span', { className: 'txri-note' }, t('sourcesEmpty'))
        : null,
      h('input', {
        type: 'text',
        placeholder: t('seedIdsShort'),
        title: t('seedIds'),
        value: seedIdsText,
        disabled: busy !== '',
        style: { minWidth: '220px' },
        onChange: (e: { target: { value: string } }) => setSeedIdsText(e.target.value),
      }),
      h('span', { style: { display: 'inline-flex', gap: '8px', flexShrink: 0, marginLeft: 'auto' } },
        h(Button,
          { type: 'button', className: 'txri-primary', disabled: !!busy || !scenarioId, onClick: () => run() },
          busy === 'run' ? t('running') : t('run'),
        ),
        h(Button,
          { type: 'button', disabled: !!busy || !scenarioId, onClick: () => precheck() },
          busy === 'answerability' ? t('running') : t('answerability'),
        ),
      ),
    ),
    channel === 'dataset'
      ? h(
          'div',
          { className: 'txri-bar' },
          h('label', null, `${t('dataset')}: `),
          h('textarea', {
            className: 'txri-mono',
            rows: 8,
            style: { width: '100%', boxSizing: 'border-box' as const },
            value: datasetText,
            disabled: busy !== '',
            placeholder: '{ "objects": [], "relations": [], "behaviors": [], "candidates": [] }',
            onChange: (e: { target: { value: string } }) => {
              const raw = e.target.value
              try {
                const obj = JSON.parse(raw) as unknown
                setDatasetText(obj !== null && typeof obj === 'object' ? JSON.stringify(obj, null, 2) : raw)
              } catch {
                setDatasetText(raw)
              }
            },
          }),
          h(
            'div',
            { className: 'txri-bar' },
            h(Button, {
              type: 'button',
              'data-e2e': 'dataset-sample',
              disabled: busy !== '',
              onClick: () => setDatasetText(sampleDatasetText()),
            }, t('datasetSampleBtn')),
            h(
              'label',
              { className: 'txri-note', style: { display: 'inline-flex', gap: 6, alignItems: 'center' } },
              t('datasetUpload'),
              h('input', {
                type: 'file',
                accept: '.json,application/json',
                'data-e2e': 'dataset-file',
                disabled: busy !== '',
                onChange: (e: { target: { files: FileList | null } }) => {
                  const f = e.target.files?.[0]
                  if (!f) return
                  void f.text().then((txt) => {
                    try {
                      setDatasetText(JSON.stringify(JSON.parse(txt), null, 2))
                    } catch {
                      setDatasetText(txt)
                      setError(t('datasetInvalid'))
                    }
                  })
                },
              }),
            ),
            h('span', { className: 'txri-note' }, t('datasetFieldsHint')),
          ),
          h('p', { className: 'txri-note' }, t('datasetHint')),
        )
      : h('p', { className: 'txri-note' }, t('sourceHint')),
    // 可答性预检报告（P0-1）：coverage + 缺口（含可执行建议动作），可答再进 pipeline
    answerability
      ? h(
          'div',
          { className: `txri-precheck-card ${answerability.answerable ? 'ok' : 'warn'}` },
          h(
            'p',
            null,
            h('span', { className: `tag ${answerability.answerable ? 'ok' : 'warn'}` },
              answerability.answerable ? t('answerable') : t('notAnswerable')),
            ` ${t('coverageReady').replace('{n}', String(answerability.satisfied)).replace('{m}', String(answerability.checked)).replace('{p}', String(Math.round(answerability.coverage * 100)))}`,
          ),
          h('div', { className: 'txri-pbar' }, h('div', { className: 'txri-pfill', style: { width: `${Math.round(answerability.coverage * 100)}%` } })),
          ...(report === null
            ? [
                ...(answerability.requiredInputs.length > 0
                  ? [h('p', { key: 'req', className: 'txri-note' }, `${t('requiredInputs')}: ${answerability.requiredInputs.map((f) => featureNameOf(t, f)).join('、')}${t('reqSeedHint')}`)]
                  : []),
                ...answerability.gaps.map((g, i) => {
                  const action = g.suggestedAction === 'clarify' ? t('actionClarify')
                    : g.suggestedAction === 'query-objects' ? t('actionQuery')
                    : g.suggestedAction === 'switch-scenario' ? t('actionSwitch')
                    : g.suggestedAction
                  return h('p', { key: `ag-${i}`, className: 'txri-note' }, `[${g.kind}] ${g.name}：${g.detail} → ${action}`)
                }),
                ...(channel === 'source' ? [h('p', { key: 'pnote', className: 'txri-note' }, t('precheckStaticNote'))] : []),
                ...(answerability.answerable ? [] : [h('p', { key: 'pnext', className: 'txri-note' }, t('precheckNextStep'))]),
              ]
            : [h('p', { key: 'pdone', className: 'txri-note' }, t('precheckDone'))]),
        )
      : null,
    dataTrust
      ? h(
          'p',
          { className: 'txri-note' },
          `${t('dataTrust')}: ${dataTrust.provenance === 'connector' ? t('dataTrustConnector') : dataTrust.provenance === 'file' ? t('dataTrustFile') : t('dataTrustInline')}（${dataTrust.verified ? t('verified') : t('unverified')}）— ${dataTrust.note}`,
        )
      : null,
    // 缺口1：补数重算预填提示（复核面一键带出；可清除关联）
    refillsRunId !== ''
      ? h(
          'div',
          { key: 'rfl', className: 'txri-warnbox', 'data-e2e': 'refills-note' },
          `${t('refillsRun')}: ${refillsRunId}${refillHint !== '' ? ` · ${refillHint}` : ''}`,
          ' ',
          h(Button,
            {
              type: 'button',
              'data-e2e': 'clear-refill',
              disabled: busy !== '',
              onClick: () => {
                setRefillsRunId('')
                setRefillHint('')
              },
            },
            t('clearRefill'),
          ),
        )
      : null,
    h('div', { className: 'txri-panel' }, ...resultView()),
  )
}

/** 报表页（chat-run-report S2.7）：沉淀的 surface 换 run 复用（绑定按稳定字段引用重解析）。 */
function ReportPages(props: { t: (k: string) => string; ctx: Ctx; onGoRun?: () => void }) {
  const { t, ctx, onGoRun } = props
  const api = ctx.remote['ontoRuntime']
  const [pages, setPages] = useState<ReportPage[]>([])
  const [pageId, setPageId] = useState('')
  const [runs, setRuns] = useState<Array<{ runId: string; scenarioId?: string; package?: { name?: string; version?: string }; savedAt?: string }>>([])
  const [runId, setRunId] = useState('')
  const [report, setReport] = useState<RunReport | null>(null)
  const [compareRunId, setCompareRunId] = useState('')
  const [diff, setDiff] = useState<RunDiffView | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!api) return
    void (async () => {
      setError('')
      try {
        const out = unwrap<{ pages: ReportPage[] }>(await api.listReportPages())
        const list = out.pages ?? []
        setPages(list)
        if (list.length > 0) {
          setPageId((prev) => (prev !== '' ? prev : list[0].pageId))
          setRunId((prev) => (prev !== '' ? prev : list[0].createdFrom.runId))
        }
        const runsOut = unwrap<{ runs: Array<{ runId: string }> }>(await api.listRuns())
        setRuns(runsOut.runs ?? [])
      } catch (e) {
        setError(errText(e))
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!api || pageId === '' || runId === '') return
    let live = true
    setReport(null)
    void (async () => {
      setError('')
      try {
        const out = unwrap<{ report: RunReport }>(await api.getRunReport({ runId }))
        if (!live) return
        setReport(out.report)
      } catch (e) {
        if (!live) return
        setError(errText(e))
      }
    })()
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageId, runId])

  // 对比入口（report-export-compare）：选第二 run 即出对比卡，页面与对话同源
  useEffect(() => {
    if (!api || runId === '' || compareRunId === '' || compareRunId === runId) {
      setDiff(null)
      return
    }
    let live = true
    // 换 pair/换 run/换页即刻清旧卡，不残留到新数据落地
    setDiff(null)
    void (async () => {
      try {
        const out = unwrap<{ diff: Parameters<typeof diffViewOf>[0] }>(
          await api.compareRuns({ runIdA: runId, runIdB: compareRunId }),
        )
        if (!live) return
        setDiff(diffViewOf(out.diff))
      } catch (e) {
        if (!live) return
        setDiff(null)
        setError(errText(e))
      }
    })()
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageId, runId, compareRunId])

  const page = pages.find((p) => p.pageId === pageId)
  // 渲染前校验闸（S2.2 两处共用）：wire 面数据亦须过同一契约
  const checked = page ? validateReportSurface(page.surface) : null
  const runOptionLabel = (r: { runId: string; scenarioId?: string; package?: { name?: string; version?: string }; savedAt?: string }): string =>
    `${r.runId} · ${r.savedAt !== undefined ? fmtLocalShort(r.savedAt) : ''}`
  const runOptionTitle = (r: { runId: string; scenarioId?: string; package?: { name?: string; version?: string }; savedAt?: string }): string =>
    [r.runId, r.scenarioId,
      r.package?.name !== undefined ? `${r.package.name}@${r.package.version ?? ''}` : '',
      r.savedAt !== undefined ? fmtLocalTime(r.savedAt) : ''].filter((x) => x !== '' && x !== undefined).join(' · ')
  const runOptions = runs.filter(
    (r) =>
      page === undefined ||
      r.runId === page.createdFrom.runId ||
      (r.package?.name ?? '') === page.createdFrom.package.name,
  )
  const latestSaved = [...runs].sort((a, b) => String(b.savedAt ?? '').localeCompare(String(a.savedAt ?? '')))[0]
  const staleSnapshot = latestSaved !== undefined && runId !== '' && runId !== latestSaved.runId
  return h(
    'div',
    { className: 'txri-gov' },
    h('span', { className: 'txri-sr' }, 'humanReviewRequired=true'),
    h('h3', null, t('pages')),
    h('p', { className: 'txri-sub' }, t('pagesSubtitle')),
    error ? h('p', { className: 'txri-err' }, `${t('error')}: ${error}`) : null,
    report !== null
      ? h(
          'div',
          { className: 'txri-cmp-summary', 'data-e2e': 'pages-conclusion' },
          h('p', { className: 'txri-cmp-lead' },
            t('pagesConclusion')
              .replace('{c}', String(report.summary.candidateCount))
              .replace('{r}', fmtNum(report.summary.maxRiskScore))
              .replace('{s}', dataStatusText(t, report.summary.dataStatus ?? ''))
            + (report.summary.humanReviewRequired ? ` · ${t('humanReview')}` : '')),
          staleSnapshot ? h('p', { className: 'txri-note' }, t('pagesStaleBadge')) : null,
          h(Button, { type: 'button', className: 'txri-secondary', onClick: () => onGoRun?.() }, t('pagesGoRun')),
        )
      : null,
    pages.length === 0
      ? h('p', { className: 'txri-note' }, t('pagesEmpty'))
      : h(
          'div',
          null,
          h(
            'div',
            { className: 'txri-bar' },
            h('label', null, `${t('pages')}: `),
            h(
              'select',
              { value: pageId, onChange: (e: { target: { value: string } }) => setPageId(e.target.value) },
              ...pages.map((p) => h('option', { key: p.pageId, value: p.pageId, title: p.pageId }, p.name)),
            ),
            h('label', null, `${t('pagesRun')}: `),
            h(
              'select',
              { value: runId, onChange: (e: { target: { value: string } }) => setRunId(e.target.value) },
              ...runOptions.map((r) => h('option', { key: r.runId, value: r.runId, title: runOptionTitle(r) }, runOptionLabel(r))),
            ),
            h('label', null, `${t('compareWith')}: `),
            h(
              'select',
              {
                value: compareRunId,
                onChange: (e: { target: { value: string } }) => setCompareRunId(e.target.value),
              },
              h('option', { value: '' }, t('compareNone')),
              ...runOptions
                .filter((r) => r.runId !== runId)
                .map((r) => h('option', { key: r.runId, value: r.runId, title: runOptionTitle(r) }, runOptionLabel(r))),
            ),
            compareRunId === ''
              ? h('span', { className: 'txri-note' }, t('compareHint'))
              : null,
          ),
          diff !== null ? h(ComparePanel, { diff, t }) : null,
          page && report
            ? checked !== null && checked.ok
              ? h(ReportSurface, {
                  surface: checked.value,
                  report,
                  t,
                  navigate: () => {},
                  diff: diff ?? undefined,
                })
              : h(
                  'div',
                  null,
                  h('p', { className: 'txri-note' }, t('reportBadSurface')),
                  reportTextSummary(report, t),
                )
            : h('p', { className: 'txri-note' }, t('reportLoading')),
        ),
  )
}

/* ── 复核面（issue #30 WP-A）：队列 → 证据 → 决定 → 治理链（形制参照 apps/aml 治理工作台） ── */

function Tag(props: { text: string; tone?: 'ok' | 'warn' | 'err'; title?: string }) {
  const cls = props.tone ? `tag ${props.tone}` : 'tag'
  return h('span', { className: cls, title: props.title }, props.text)
}

function reviewTone(status: string): 'ok' | 'warn' | 'err' | undefined {
  if (status === 'approved') return 'ok'
  if (status === 'pending' || status === 'returned') return 'warn'
  if (status === 'rejected') return 'err'
  return undefined
}

function chainTone(status: string): 'ok' | 'warn' | 'err' | undefined {
  if (status === 'succeeded' || status === 'approved' || status === 'consumed' || status === 'passed') return 'ok'
  if (status === 'executing' || status === 'pending' || status === 'dispatched' || status === 'unknown' || status === 'returned') return 'warn'
  if (status === 'failed' || status === 'rejected' || status === 'canceled') return 'err'
  return undefined
}

/** 执行/对账结果色调：succeeded 绿；补偿/在途存疑 警示；failed 红（不得把 unknown 当成功）。 */
function statusToneOf(status: string): 'ok' | 'warn' | 'err' {
  if (status === 'succeeded') return 'ok'
  if (status === 'failed') return 'err'
  return 'warn'
}

/** 演练/模拟判定（与服务端 connectorNature 同口径）：kind 非 formal 一律演练标注。 */
function connectorSimulated(connector?: { id: string; env: string; kind?: string }): boolean {
  if (connector === undefined) return false
  const kind = connector.kind ?? (connector.id === 'dryrun' ? 'dryrun' : 'simulated')
  return kind !== 'formal'
}

function connectorDisplayOf(t: (k: string) => string, connector?: { id: string; env: string; kind?: string }): string {
  if (connector === undefined) return '—'
  if (connectorSimulated(connector)) return t('simulatedConnector')
  return `${connector.id}/${connector.env}${connector.kind ? `/${connector.kind}` : ''}`
}

function behaviorDisplayOf(id: string): string {
  const name = UI_MAP.behaviors[id]?.name
  return name === undefined || name === '' ? id : name
}

/** 对象引用 → 业务可读标签（对象中文名 · 实例号）；原始引用保留在 title/技术详情。 */
function objectDisplayOf(ref: string): string {
  const at = ref.indexOf(':')
  if (at <= 0) return ref
  const type = ref.slice(0, at)
  const id = ref.slice(at + 1)
  const name = UI_MAP.objects[type]?.name
  return `${name === undefined || name === '' ? type : name} · ${id}`
}

/** 长哈希/回执缩略（前 12 位 + 省略号；全量进 title）。 */
function shortRef(ref: string): string {
  return ref.length > 20 ? `${ref.slice(0, 16)}…` : ref
}

function shortDecisionId(id: string): string {
  return shortRef(id)
}

/** ISO → 本机时区 'YYYY-MM-DD HH:mm:ss'（跨表面时间口径统一为本机时间；ISO 原值进 title）。 */
function fmtLocalTime(iso: string | undefined): string {
  if (iso === undefined || iso === '') return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** ISO → 本机时区短格式 'MM-DD HH:mm'（列表/下拉用）。 */
function fmtLocalShort(iso: string | undefined): string {
  if (iso === undefined || iso === '') return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 演示/测试身份白名单脱敏（截图与试点环境不暴露工程账号）。 */
function demoActorOf(t: (k: string) => string, raw: string): string {
  const s = raw.replace(/^host:/, '')
  return /demo-|browser-e2e|human-reviewer@campus|验收测试/i.test(s) ? t('demoActor') : s
}

/** 动作状态业务文案（演练链路独立于真实成败：演练完成/演练失败/演练处理中）。 */
function actionStatusOf(t: (k: string) => string, status: string, simulated: boolean): { text: string; tone: 'ok' | 'warn' | 'err' } {
  if (simulated) {
    if (status === 'succeeded') return { text: t('actionDrillDone'), tone: 'warn' }
    if (status === 'failed') return { text: t('actionDrillFailed'), tone: 'err' }
    return { text: t('actionDrillPending'), tone: 'warn' }
  }
  if (status === 'succeeded') return { text: t('actionDone'), tone: 'ok' }
  if (status === 'failed') return { text: t('actionFailed'), tone: 'err' }
  return { text: t('actionPending'), tone: 'warn' }
}

function relationDisplayOf(t: (k: string) => string, id: string): string {
  const suffix = id.replace(/^REL-[A-Z0-9]+-/, '').replace(/-/g, '_').toUpperCase()
  const key: Record<string, string> = {
    COVERS: 'relCovers',
    CONTAINS: 'relContains',
    REFERENCES: 'relReferences',
    OWNS: 'relOwns',
    USES: 'relUses',
  }
  const k = key[suffix]
  return k === undefined ? id : `${t(k)}（${id}）`
}

function featureNameOf(t: (k: string) => string, name: string): string {
  if (name === 'fillRatio') return t('featureFillRatio')
  if (name === 'mixCount') return t('featureMixCount')
  if (name === 'hazardFlag') return t('featureHazardFlag')
  if (name === 'binId') return t('featureBinId')
  return name
}

/** 规则 ID → 中文名（UI_MAP.ruleNames 随包冻结；旧生成物缺省回退原 ID）。 */
function ruleNameOf(id: string): string {
  const names = (UI_MAP as { ruleNames?: Record<string, string> }).ruleNames
  const n = names?.[id]
  return n === undefined || n === '' ? id : n
}

function humanizeFeatureTokens(t: (k: string) => string, text: string): string {
  return text
    .replace(/\bfillRatio\b/g, t('featureFillRatio'))
    .replace(/\bmixCount\b/g, t('featureMixCount'))
    .replace(/\bhazardFlag\b/g, t('featureHazardFlag'))
}

type ReviewStatus = 'pending' | 'approved' | 'rejected' | 'returned'

interface RunRow {
  runId: string
  scenarioId: string
  package: { name: string; version: string }
  datasetDigest: string
  auditPassed: boolean
  dataStatus?: string
  contractStatus?: string
  candidateCount?: number
  candidateReviews?: Record<string, string>
  savedAt: string
  reviewStatus: ReviewStatus
  latestDecision?: {
    decisionId: string
    decision: 'approved' | 'rejected' | 'returned'
    createdAt: string
    reason?: string
    candidateIds: string[]
  }
}

interface CandidateDetail {
  candidateId: string
  objectRef: string
  riskScore: number
  riskLevel?: string
  hitRuleIds: string[]
  evidenceChains: Array<{ ruleId: string; score: number; evidence: string; evidenceState?: string }>
  narrative: string[]
  /** 六证据态（与 narrative 同序同长）：旧记录缺此键 → 行前缀显式 [未标注]。 */
  narrativeStates?: string[]
  pendingChecks: Array<{
    ruleId?: string
    missing?: string[]
    note: string
    /** 缺口1 可执行回指：缺特征类待核实 → 回查询/补数重算预填。 */
    refill?: {
      missingFeatures: string[]
      sourceTypes: string[]
      seedIds: string[]
      suggestedAction: string
    }
  }>
  pendingVerification: boolean
}

/** 补数预填（issue #33 缺口1）：复核面「补数重算」→ 运行 tab 一键带出种子/关联。 */
interface RunPrefill {
  scenarioId?: string
  seedIds?: string
  refillsRunId?: string
  missingHint?: string
  /** 触发序号：同载荷重复点击也要重新应用。 */
  nonce: number
}

/** 回查询预填：复核面「回查询补数」→ 对象 tab 一键带出类型过滤。 */
interface ObjectPrefill {
  typeFilter?: string
  missingHint?: string
  nonce: number
}

interface RunDetail {
  record: {
    runId: string
    package: { name: string; version: string }
    scenarioId: string
    datasetDigest: string
    savedAt: string
    result: {
      candidates: CandidateDetail[]
      ruleHitLog: Array<{ ruleId: string; candidateId: string; score: number; ts: string }>
      reviewGate?: { threshold: number; required: boolean; requireReviewFor: string[] }
      audit: {
        checks: Array<{ check: string; closed: boolean; detail: string }>
        forbiddenPhraseHits: Array<{ phrase: string; where: string }>
        passed: boolean
      }
      humanReviewRequired: true
      /** P0-2 可处置门判据（服务端 validateReviewDecision 同源；缺省未判定按可处置，服务端仍权威校验）。 */
      dataStatus?: string
      contractStatus?: string
    }
  }
}

interface ChainData {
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
    payload: Record<string, unknown>
  }>
  actions: Array<{
    actionId: string
    decisionId?: string
    proposalId?: string
    behaviorId: string
    objectRef: string
    status: string
    phase?: string
    approvalDigest: string
    externalRef?: string
    /** 失败原因（DISPATCH_RECHECK_FAILED 等拒绝码）；由服务端按需带出。 */
    error?: string
    connector?: { id: string; env: string; kind?: string }
  }>
}

function isReconcilePending(a: ChainData['actions'][number]): boolean {
  return a.status === 'unknown' || a.status === 'dispatched' || a.phase === 'dispatched'
}

/** 经验卡（反馈闭环②）：复核面回填用的最小投影（签名/结论/误迁移/沉淀）。 */
interface ExperienceNoteView {
  runId: string
  signature: { scenarioId: string; packageScope: string }
  outcome: string
  outcomeReason?: string
  counterexample: boolean
  reviewFocus?: string[]
  misTransfer?: { judged: boolean; by: string; note: string }
  savedAt: string
}

interface ReviewListProps {
  t: (k: string) => string
  runs: RunRow[]
  filter: 'all' | ReviewStatus
  setFilter: (v: 'all' | ReviewStatus) => void
  busy: string
  detail: RunDetail | null
  loadRuns: () => void
  openRun: (runId: string) => void
  query: string
  setQuery: (v: string) => void
  limit: number
  setLimit: (v: number | ((prev: number) => number)) => void
}

function ReviewListView(props: ReviewListProps): ReactNode[] {
  const { t, runs, filter, setFilter, busy, detail, loadRuns, openRun, query, setQuery, limit, setLimit } = props
  const q = query.trim().toLowerCase()
  const filtered = runs.filter((r) =>
    (filter === 'all' || r.reviewStatus === filter)
    && (q === ''
      || r.runId.toLowerCase().includes(q)
      || r.scenarioId.toLowerCase().includes(q)
      || `${r.package?.name ?? ''}@${r.package?.version ?? ''}`.toLowerCase().includes(q)))
  const sorted = [...filtered].sort((a, b) => (a.savedAt < b.savedAt ? 1 : a.savedAt > b.savedAt ? -1 : 0))
  const shown = sorted.slice(0, limit)
  const counts = {
    all: runs.length,
    pending: runs.filter((r) => r.reviewStatus === 'pending').length,
    approved: runs.filter((r) => r.reviewStatus === 'approved').length,
    rejected: runs.filter((r) => r.reviewStatus === 'rejected').length,
    returned: runs.filter((r) => r.reviewStatus === 'returned').length,
  }
  return [
    h(
      'div',
      { key: 'bar', className: 'txri-bar' },
      h(Button, { type: 'button', disabled: !!busy, onClick: () => loadRuns() }, t('refresh')),
      h('span', { className: 'txri-note' }, `${t('queueTotal')}: ${runs.length}`),
      ...(
        [
          ['all', t('filterAll')],
          ['pending', t('filterPending')],
          ['approved', t('filterApproved')],
          ['rejected', t('filterRejected')],
          ['returned', t('filterReturned')],
        ] as Array<['all' | ReviewStatus, string]>
      ).map(([key, label]) =>
        h(Button,
          {
            key,
            type: 'button',
            className: filter === key ? 'txri-primary' : '',
            onClick: () => setFilter(key),
          },
          `${label} (${counts[key]})`,
        ),
      ),
      h('input', {
        type: 'search',
        'data-e2e': 'review-queue-search',
        placeholder: t('queueSearchPh'),
        'aria-label': t('queueSearchPh'),
        value: query,
        disabled: !!busy,
        style: { minWidth: '180px' },
        onChange: (e: { target: { value: string } }) => {
          setQuery(e.target.value)
          setLimit(80)
        },
      }),
    ),
    h(
      'div',
      { key: 'cnt', className: 'txri-bar' },
      h('span', { className: 'txri-note' },
        t('queueShowing').replace('{shown}', String(shown.length)).replace('{total}', String(sorted.length))),
      sorted.length > shown.length
        ? h(Button, {
            type: 'button',
            'data-e2e': 'review-queue-more',
            disabled: !!busy,
            onClick: () => setLimit((n) => n + 80),
          }, `${t('queueShowMore')} (+${Math.min(40, sorted.length - shown.length)})`)
        : null,
    ),
    sorted.length > 0
      ? h(
          'table',
          { key: 'tbl', className: 'txri-queue-table' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              h('th', null, t('runId')),
              h('th', null, t('reviewColDataBasis')),
              h('th', null, t('reviewStatus')),
              h('th', null, t('reviewColAudit')),
              h('th', null, t('savedAt')),
              h('th', null, t('colActions')),
            ),
          ),
          h(
            'tbody',
            null,
            ...shown.map((r) =>
              h(
                'tr',
                { key: r.runId },
                h('td', { className: 'txri-mono', title: `${r.runId} · ${r.scenarioId} · ${r.package?.name ?? ''}@${r.package?.version ?? ''}` },
                  h('div', null, r.runId),
                  h('div', { className: 'txri-note', style: { fontFamily: 'inherit', fontSize: '12px', lineHeight: 1.45, overflowWrap: 'anywhere' } }, r.scenarioId),
                  h('div', { className: 'txri-note txri-mono', style: { fontSize: '11.5px', lineHeight: 1.35 } }, `${r.package?.name ?? '—'}@${r.package?.version ?? ''}`)),
                h(
                  'td',
                  null,
                  h(Tag, {
                    text: dataStatusShortText(t, r.dataStatus),
                    tone: r.dataStatus === undefined ? undefined : statusTone(r.dataStatus),
                  }),
                ),
                h(
                  'td',
                  null,
                  h(Tag, {
                    ...(() => {
                      const disp = reviewStatusDisplay(t, r)
                      return {
                        text: disp.text,
                        tone: disp.tone,
                        ...(r.latestDecision?.reason ? { title: r.latestDecision.reason } : {}),
                      }
                    })(),
                  }),
                ),
                h(
                  'td',
                  null,
                  h(Tag, {
                    text: r.auditPassed
                      ? (r.dataStatus === 'insufficient' ? t('auditStructuralShort') : t('auditPass'))
                      : t('auditFail'),
                    tone: r.auditPassed ? (r.dataStatus === 'insufficient' ? 'warn' : 'ok') : 'err',
                  }),
                ),
                h('td', { className: 'txri-mono', title: r.savedAt }, fmtLocalShort(r.savedAt)),
                h(
                  'td',
                  null,
                  h(Button,
                    {
                      type: 'button',
                      className: detail?.record.runId === r.runId ? 'txri-primary' : '',
                      disabled: !!busy,
                      onClick: () => openRun(r.runId),
                    },
                    t('openDetail'),
                  ),
                ),
              ),
            ),
          ),
        )
      : h(EmptyState, { key: 'empty', text: t('empty') }),
  ]
}

interface ReviewEvidenceProps {
  t: (k: string) => string
  detail: RunDetail | null
  selectedCandidate: string
  setSelectedCandidate: (v: string) => void
  /** 点选候选页签时联动：查看该候选并纳入复核提交范围（由 ReviewPanel 注入）。 */
  onPickCandidate?: (id: string) => void
  candidateStatuses?: Record<string, string>
  section?: 'summary' | 'detail' | 'all'
  onRefill?: (p: { scenarioId?: string; seedIds?: string; refillsRunId?: string; missingHint?: string }) => void
  onQuery?: (p: { typeFilter?: string; missingHint?: string }) => void
}

function ReviewEvidenceView(props: ReviewEvidenceProps): ReactNode[] {
  const { t, detail, selectedCandidate, setSelectedCandidate, onPickCandidate } = props
  const section = props.section ?? 'all'
  if (!detail) {
    return section === 'detail' ? [] : [h('p', { key: 'ne', className: 'txri-note' }, t('noDetail'))]
  }
  const rec = detail.record
  const res = rec.result
  const cands = res.candidates ?? []
  const noEvidenceText = res.dataStatus === 'insufficient' ? t('evidenceEmptyInsufficient') : t('evidenceEmpty')
  const summary: ReactNode[] = []
  const detailNodes: ReactNode[] = []
  if (section !== 'detail') {
    summary.push(h('h3', { key: 'et' }, t('evidence')))
    summary.push(
      h(
        'p',
        { key: 'er', className: 'txri-note txri-mono', title: rec.datasetDigest },
        rec.runId,
        h('span', { key: 'fp' }, ` · ${t('datasetFp')}: ${rec.datasetDigest.slice(0, 12)}…`),
      ),
    )
    summary.push(
      h(
        'div',
        { key: 'meta', className: 'txri-meta-grid' },
        h(
          'div',
          { className: 'txri-meta-row' },
          h('span', null, `${t('scenario')}: ${rec.scenarioId}`),
          h('span', null, `${t('package')}: ${rec.package.name}@${rec.package.version}`),
          h('span', null, `${t('threshold')}: ${fmtNum(res.reviewGate?.threshold)}`),
        ),
        h(
          'div',
          { className: 'txri-meta-row' },
          h('span', { className: 'txri-nowrap', title: rec.savedAt }, `${t('savedAt')}: ${fmtLocalTime(rec.savedAt)}`),
          res.dataStatus !== undefined
            ? h('span', { className: 'txri-meta-kv' }, `${t('dataStatus')}: `, h(Tag, { text: dataStatusText(t, res.dataStatus), tone: statusTone(res.dataStatus) }))
            : null,
          res.contractStatus !== undefined
            ? h('span', { className: 'txri-meta-kv' }, `${t('contractStatus')}: `, h(Tag, { text: contractStatusText(t, res.contractStatus), tone: statusTone(res.contractStatus) }))
            : null,
          h('span', { className: 'txri-meta-kv' }, `${t('reviewColAudit')}: `, h(Tag, {
            text: res.audit?.passed
              ? (res.dataStatus === 'insufficient' ? t('auditPassStructural') : t('auditPass'))
              : t('auditFail'),
            tone: res.audit?.passed ? (res.dataStatus === 'insufficient' ? 'warn' : 'ok') : 'err',
          })),
        ),
      ),
    )
    if (res.dataStatus === 'insufficient') {
      summary.push(h('div', { key: 'dispose', className: 'txri-warnbox', 'data-e2e': 'dispose-banner' }, t('disposeBannerInsufficient')))
    } else if (typeof res.contractStatus === 'string' && res.contractStatus !== 'conformant') {
      summary.push(h('div', { key: 'dispose', className: 'txri-warnbox', 'data-e2e': 'dispose-banner' }, t('disposeBannerContract')))
    }
  }
  if (cands.length === 0) {
    if (section !== 'detail') summary.push(h('p', { key: 'nc', className: 'txri-note' }, t('noCandidates')))
    return section === 'detail' ? [] : summary
  }
  const current = cands.find((c) => c.candidateId === selectedCandidate) ?? cands[0]
  if (section !== 'detail') {
    summary.push(
      h(
        'div',
        { key: 'sel', className: 'txri-cand-row' },
        h('span', { className: 'txri-note' }, `${t('candidates')}:`),
        ...cands.map((c) =>
          h(Button,
            {
              key: c.candidateId,
              type: 'button',
              className: current && c.candidateId === current.candidateId ? 'txri-primary' : '',
              title: t('candTabHint'),
              onClick: () => {
                setSelectedCandidate(c.candidateId)
                onPickCandidate?.(c.candidateId)
              },
            },
            `${c.candidateId}${props.candidateStatuses?.[c.candidateId] ? ` · ${props.candidateStatuses[c.candidateId]}` : ''}`,
          ),
        ),
      ),
    )
    if (current) {
      const warn = current.pendingVerification || (current.pendingChecks?.length ?? 0) > 0
      summary.push(
        h(
          'div',
          { key: 'cmeta', className: 'txri-note' },
          `${t('objectRef')}: ${objectDisplayOf(current.objectRef)} · `,
          `${t('riskScore')}: ${current.riskScore.toFixed(3)}`,
          current.riskLevel ? ` · ${t('riskLevel')}: ${current.riskLevel}` : '',
          ` · ${t('hitRules')}: ${t('ruleCount').replace('{n}', String(current.hitRuleIds.length))}`,
        ),
      )
      if (warn) {
        const pcs = current.pendingChecks ?? []
        summary.push(h('div', { key: 'warn', className: 'txri-warnbox' },
          pcs.length === 0
            ? `${t('pendingChecks')} · ${t('pendingChecksEmpty')}`
            : [
                h('div', { key: 'wt' }, `${t('pendingChecks')}（${pcs.length}）`),
                h('ul', { key: 'wl', style: { margin: '4px 0 0', paddingLeft: '18px' } },
                  ...pcs.slice(0, 3).map((p, i) => {
                    const note = p.note === undefined ? '' : humanizeFeatureTokens(t, p.note)
                    const miss = p.missing?.length
                      ? t('missingShort').replace('{features}', p.missing.map((f) => featureNameOf(t, f)).join(' / '))
                      : ''
                    const text = note !== '' ? note : (miss !== '' ? miss : '—')
                    return h('li', { key: i },
                      p.ruleId ? h('span', { className: 'txri-ruleid', title: p.ruleId }, ruleNameOf(p.ruleId)) : null,
                      p.ruleId ? ' ' : null,
                      text,
                    )
                  }),
                  ...(pcs.length > 3 ? [h('li', { key: 'more' }, `+${pcs.length - 3}`)] : []),
                ),
              ]))
      }
      if (current.narrative?.length) {
        summary.push(h('h4', { key: 'nch' }, t('narrative')))
        summary.push(
          h('ul', { key: 'ncl' }, ...current.narrative.map((n, i) =>
            h(
              'li',
              { key: i },
              h(Tag, { text: evidenceStateTag(t, current.narrativeStates?.[i]) }),
              ' ',
              n,
            ),
          )),
        )
      }
    }
  }
  if (section !== 'summary') {
    detailNodes.push(h('h3', { key: 'edt', 'data-e2e': 'evidence-root', style: { scrollMarginTop: '64px' } }, t('evidenceDetailTitle')))
    if (current) {
      detailNodes.push(h('h4', { key: 'ech' }, t('evidenceDetail')))
      detailNodes.push(
        current.evidenceChains?.length
          ? h(
              'ul',
              { key: 'ecl' },
              ...current.evidenceChains.map((e, i) =>
                h(
                  'li',
                  { key: `${e.ruleId}-${i}` },
                  h(Tag, { text: evidenceStateTag(t, e.evidenceState), tone: e.evidenceState === 'computed' ? 'ok' : undefined }),
                  ' ',
                  h('span', { className: 'txri-scorechip', title: e.ruleId }, `${t('ruleScore')} ${Number.isFinite(e.score) ? e.score.toFixed(3) : '—'}`),
                  ' ',
                  e.evidence,
                ),
              ),
            )
          : h('p', { key: 'ece', className: 'txri-note' }, noEvidenceText),
      )
      detailNodes.push(h('h4', { key: 'pch' }, t('pendingChecks')))
      detailNodes.push(
        current.pendingChecks?.length
          ? h(
              'ul',
              { key: 'pcl' },
              ...current.pendingChecks.map((p, i) => {
                const humanNote = p.note === undefined ? '' : humanizeFeatureTokens(t, p.note)
                return h(
                  'li',
                  { key: i },
                  p.ruleId ? h('span', { className: 'txri-ruleid', title: p.ruleId }, ruleNameOf(p.ruleId)) : null,
                  p.missing?.length && humanNote === ''
                    ? h('span', null, `${t('missingShort').replace('{features}', p.missing.map((f) => featureNameOf(t, f)).join(' / '))} `)
                    : null,
                  humanNote !== '' ? humanNote : null,
                  p.refill !== undefined
                    ? h(
                        'div',
                        { key: `rf${i}`, style: { marginTop: '4px' } },
                        h('span', { className: 'txri-note' },
                          `${t('refillSeeds')}: ${p.refill.seedIds.join(', ') || '—'}`
                          + (p.refill.sourceTypes.length ? ` · ${t('refillSources')}: ${p.refill.sourceTypes.join(', ')}` : '')),
                        ' ',
                        h(Button,
                          {
                            type: 'button',
                            'data-e2e': 'refill-query',
                            onClick: () =>
                              props.onQuery?.({
                                ...(p.refill?.sourceTypes[0] !== undefined ? { typeFilter: p.refill.sourceTypes[0] } : {}),
                                missingHint: `${t('missingFeatures')}: ${(p.refill?.missingFeatures ?? []).join(', ')}`,
                              }),
                          },
                          t('refillQuery'),
                        ),
                        ' ',
                        h(Button,
                          {
                            type: 'button',
                            'data-e2e': 'refill-rerun',
                            onClick: () =>
                              props.onRefill?.({
                                ...(detail?.record.scenarioId !== undefined ? { scenarioId: detail.record.scenarioId } : {}),
                                seedIds: (p.refill?.seedIds ?? []).join(','),
                                ...(detail?.record.runId !== undefined ? { refillsRunId: detail.record.runId } : {}),
                                missingHint: `${t('missingFeatures')}: ${(p.refill?.missingFeatures ?? []).join(', ')}`,
                              }),
                          },
                          t('refillRerun'),
                        ),
                      )
                    : null,
                )
              }),
            )
          : h('p', { key: 'pce', className: 'txri-note' }, t('pendingChecksEmpty')),
      )
    }
    detailNodes.push(h('h4', { key: 'rhl' }, t('ruleHitLog')))
    detailNodes.push(
      (res.ruleHitLog ?? []).length
        ? h(
            'table',
            { key: 'rhlt' },
            h(
              'thead',
              null,
              h('tr', null,
                h('th', null, t('colRule')),
                h('th', null, t('colCandidate')),
                h('th', null, t('ruleScore')),
                h('th', null, t('colTime')),
              ),
            ),
            h(
              'tbody',
              null,
              ...(res.ruleHitLog ?? []).map((hrow, i) =>
                h(
                  'tr',
                  { key: i },
                  h('td', { className: 'txri-mono', title: hrow.ruleId, style: { wordBreak: 'break-all' } }, ruleNameOf(hrow.ruleId)),
                  h('td', { className: 'txri-mono', title: hrow.candidateId }, hrow.candidateId),
                  h('td', null, fmtNum(hrow.score)),
                  h('td', { className: 'txri-mono', title: hrow.ts }, fmtLocalTime(hrow.ts)),
                ),
              ),
            ),
          )
        : h('p', { key: 'rhle', className: 'txri-note' }, noEvidenceText),
    )
    if ((res.ruleHitLog ?? []).length > 0) detailNodes.push(h('p', { key: 'rhsn', className: 'txri-note' }, t('ruleScoreNote')))
    detailNodes.push(h('h4', { key: 'ach' }, t('auditChecks')))
    detailNodes.push(
      (res.audit?.checks ?? []).length
        ? h(
            'ul',
            { key: 'acl' },
            ...(res.audit.checks ?? []).map((c, i) =>
              h(
                'li',
                { key: i },
                h(Tag, { text: c.closed ? t('closed') : t('open'), tone: c.closed ? 'ok' : 'warn' }),
                ' ',
                h('span', { className: 'txri-note' }, c.detail),
                ' ',
                h('span', { className: 'txri-ruleid', title: c.check }, c.check),
              ),
            ),
          )
        : h('p', { key: 'ace', className: 'txri-note' }, res.dataStatus === 'insufficient' ? t('auditChecksEmptyInsufficient') : noEvidenceText),
    )
    detailNodes.push(h('p', { key: 'fph', className: 'txri-note' }, `${t('forbiddenHits')}: ${(res.audit?.forbiddenPhraseHits ?? []).length}`))
    detailNodes.push(
      h(
        'details',
        { key: 'agloss', className: 'txri-json-adv' },
        h('summary', null, t('auditGlossaryTitle')),
        h('p', { className: 'txri-note' }, t('auditGlossary')),
      ),
    )
  }
  if (section === 'summary') return summary
  if (section === 'detail') return detailNodes
  return [...summary, ...detailNodes]
}

interface ReviewFormProps {
  t: (k: string) => string
  detail: RunDetail | null
  selectedIds: string[]
  setSelectedIds: (v: string[] | ((prev: string[]) => string[])) => void
  candidateStatuses?: Record<string, string>
  decision: 'approved' | 'rejected' | 'returned' | 'submitted' | ''
  setDecision: (v: 'approved' | 'rejected' | 'returned' | 'submitted' | '') => void
  reason: string
  setReason: (v: string) => void
  reasonRequired: boolean
  canSubmit: boolean
  submitReview: () => void
  exportAudit: () => void
  busy: string
  reasonOk: boolean
  approvedBlocked: boolean
  disposeBlock: 'insufficient' | 'contract' | null
  okMsg: string
}

function ReviewFormView(props: ReviewFormProps): ReactNode[] {
  const { t, detail, selectedIds, setSelectedIds, decision, setDecision, reason, setReason,
    reasonRequired, canSubmit, submitReview, exportAudit, busy, reasonOk, approvedBlocked,
    disposeBlock, okMsg } = props
  if (!detail) return []
  const cands = detail.record.result.candidates ?? []
  if (cands.length === 0) return []
  const focusCand = cands.find((c) => c.candidateId === selectedIds[0]) ?? cands[0]
  return [
    h(
      'div',
      { key: 'rf', className: 'txri-section txri-review-form' },
      h('h4', null, t('reviewForm')),
      h('p', { className: 'txri-note' }, t('reviewOnlyNote')),
      h(
        'div',
        { className: 'txri-form-summary', 'data-e2e': 'review-evidence-summary' },
        h('b', null, objectDisplayOf(focusCand.objectRef)),
        ' · ',
        `${t('riskScore')} ${fmtNum(focusCand.riskScore)}`,
        focusCand.riskLevel ? ` · ${t('riskLevel')} ${focusCand.riskLevel}` : '',
        ` · ${t('hitRules')} ${focusCand.hitRuleIds.length}`,
        ' ',
        h(Button,
          {
            type: 'button',
            className: 'txri-secondary',
            onClick: () => {
              try {
                document.querySelector('[data-e2e="evidence-root"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
              } catch { /* ignore scroll errors */ }
            },
          },
          t('viewFullEvidence'),
        ),
      ),
      h(
        'div',
        { className: 'txri-cand-row' },
        h('span', { className: 'txri-note' }, `${t('selectCandidates')}:`),
        ...cands.map((c) => {
          const on = selectedIds.includes(c.candidateId)
          return h(
            'label',
            { key: c.candidateId, style: { display: 'inline-flex', gap: '4px', alignItems: 'center' } },
            h('input', {
              type: 'checkbox',
              // e2e 稳定定位：候选勾选框（不与经验回填反例框混淆）
              'data-e2e': 'cand-check',
              checked: on,
              onChange: () => {
                setSelectedIds((prev) =>
                  on ? prev.filter((x) => x !== c.candidateId) : [...prev, c.candidateId])
              },
            }),
            h('span', { className: 'txri-mono' }, c.candidateId),
            props.candidateStatuses?.[c.candidateId]
              ? h('span', { className: 'txri-note' }, `（${props.candidateStatuses[c.candidateId]}）`)
              : null,
          )
        }),
      ),
      h(
        'div',
        { className: 'txri-cand-row' },
        h('span', { className: 'txri-note' }, `${t('decision')}:`),
        // outcomes 消费（OMF §6.5）：按 UI_MAP.approval.outcomes 生成决定路径按钮；缺省=三路径全量（向后兼容）
        ...decisionPaths().map((p) => {
          const soften = p.value === 'approved' && disposeBlock !== null
          return h(Button,
            {
              key: p.token,
              type: 'button',
              // 三路径（OMF §6.5）：通过/驳回/退回——退回=打回修改（非终局否决），必带修改意见
              className: decision === p.value && !soften ? `${p.cls} txri-decision-active` : '',
              'aria-pressed': decision === p.value && !soften,
              disabled: soften,
              title: soften ? t('approveBlockedHint') : undefined,
              'aria-disabled': soften,
              onClick: () => setDecision(p.value),
            },
            t(p.key),
          )
        }),
      ),
      h(
        'div',
        { className: 'txri-cand-row' },
        h('span', { className: 'txri-note' }, reasonRequired ? t('reasonRequired') : t('reasonLabel')),
        h('input', {
          type: 'text',
          // e2e 稳定定位：复核理由框（不依赖 placeholder 文案）
          'data-e2e': 'review-reason',
          value: reason,
          placeholder: t('reasonLabel'),
          style: { flex: '1', minWidth: '160px' },
          onInput: (e: { target: { value: string } }) => setReason(e.target.value),
        }),
      ),
      h(
        'div',
        { className: 'txri-bar txri-submit-bar' },
        h(Button,
          {
            type: 'button',
            className: 'txri-primary',
            'data-e2e': 'submit-review',
            disabled: !canSubmit,
            onClick: () => submitReview(),
          },
          t('submitReview'),
        ),
        h(Button,
          { type: 'button', disabled: !!busy || !detail, onClick: () => exportAudit() },
          t('exportAudit'),
        ),
        !reasonOk && selectedIds.length > 0
          ? h('span', { className: 'txri-note' }, t('reasonRequired'))
          : null,
        !busy && selectedIds.length === 0
          ? h('span', { className: 'txri-note', 'data-e2e': 'review-need-select' }, t('submitNeedSelect'))
          : (!busy && decision === ''
              ? h('span', { className: 'txri-note', 'data-e2e': 'review-need-decision' }, t('submitNeedDecision'))
              : null),
        disposeBlock !== null
          ? h('span', { className: 'txri-note', 'data-e2e': 'review-block-note' },
            disposeBlock === 'insufficient' ? t('reviewNoteInsufficient') : t('reviewNoteContract'))
          : null,
        okMsg ? h('span', { className: 'txri-ok' }, okMsg) : null,
      ),
    ),
  ]
}

interface ReviewExperienceProps {
  t: (k: string) => string
  detail: RunDetail | null
  expNote: ExperienceNoteView | null
  expOutcome: string
  setExpOutcome: (v: string) => void
  expReason: string
  setExpReason: (v: string) => void
  expCounter: boolean
  setExpCounter: (v: boolean | ((prev: boolean) => boolean)) => void
  expMisJudged: '' | 'true' | 'false'
  setExpMisJudged: (v: '' | 'true' | 'false') => void
  expMisNote: string
  setExpMisNote: (v: string) => void
  expFocus: string
  setExpFocus: (v: string) => void
  busy: string
  submitExperience: () => void
}

/** 经验回填面（反馈闭环②断链 A）：人工认定 → 经验卡衔接（新建/回填）。 */
function ReviewExperienceView(props: ReviewExperienceProps): ReactNode[] {
  const { t, detail, expNote, expOutcome, setExpOutcome, expReason, setExpReason, expCounter,
    setExpCounter, expMisJudged, setExpMisJudged, expMisNote, setExpMisNote, expFocus, setExpFocus,
    busy, submitExperience } = props
  if (!detail) return []
  const note = expNote
  // 反例改判也算有效变更（认定在人工：可置位/清除机械反例）——新建时勾选同理
  const counterChanged = expCounter !== (note?.counterexample === true)
  const canSubmitExp =
    !busy &&
    (expOutcome !== '' || expReason.trim() !== '' || expMisJudged !== '' || expFocus.trim() !== '' || counterChanged) &&
    (note !== null || expOutcome !== '')
  return [
    h(
      'details',
      { key: 'exp', className: 'txri-section', 'data-e2e': 'exp-section' },
      h('summary', null, t('expSection')),
      note
        ? h(
            'div',
            { key: 'en', className: 'txri-note' },
            h(Tag, {
              text: outcomeText(t, note.outcome),
              tone: note.outcome === 'success' ? 'ok' : note.outcome === 'failure' ? 'err' : 'warn',
            }),
            note.counterexample ? h(Tag, { text: t('expCounter'), tone: 'warn' }) : null,
            ' ',
            h('span', { className: 'txri-mono' }, `${t('expSignature')}: ${note.signature.packageScope} / ${note.signature.scenarioId}`),
            note.outcomeReason ? h('div', null, note.outcomeReason) : null,
            note.reviewFocus?.length
              ? h('div', { className: 'txri-mono' }, `reviewFocus: ${note.reviewFocus.join(', ')}`)
              : null,
            note.misTransfer
              ? h(
                  'div',
                  null,
                  `${t('expMisBy')}: ${note.misTransfer.by}`,
                  note.misTransfer.judged ? ` · ${t('expMisTrue')}` : '',
                  note.misTransfer.note ? ` · ${note.misTransfer.note}` : '',
                )
              : null,
          )
        : h('p', { key: 'em', className: 'txri-note' }, t('expNoteMissing')),
      h(
        'div',
        { key: 'ef', className: 'txri-cand-row' },
        h('span', { className: 'txri-note' }, `${t('expOutcome')}:`),
        h(
          'select',
          {
            value: expOutcome,
            onChange: (e: { target: { value: string } }) => setExpOutcome(e.target.value),
          },
          h('option', { value: '' }, '—'),
          ...(['success', 'partial', 'failure', 'pending-human'] as const).map((o) =>
            h('option', { key: o, value: o }, outcomeText(t, o)),
          ),
        ),
        h('input', {
          type: 'text',
          placeholder: t('expReason'),
          value: expReason,
          style: { flex: '1', minWidth: '140px' },
          onInput: (e: { target: { value: string } }) => setExpReason(e.target.value),
        }),
      ),
      h(
        'div',
        { key: 'em2', className: 'txri-cand-row' },
        // 反例勾选恒可用（认定在人工）：已有卡也可改判/清除机械反例，提交按差异发送
        h(
          'label',
          { style: { display: 'inline-flex', gap: '4px', alignItems: 'center' } },
          h('input', {
            type: 'checkbox',
            'data-e2e': 'exp-counter',
            checked: expCounter,
            onChange: () => setExpCounter((v) => !v),
          }),
          h('span', { className: 'txri-note' }, t('expCounter')),
        ),
        h('span', { className: 'txri-note' }, `${t('expMis')}:`),
        h(
          'select',
          {
            value: expMisJudged,
            onChange: (e: { target: { value: string } }) =>
              setExpMisJudged(e.target.value as '' | 'true' | 'false'),
          },
          h('option', { value: '' }, '—'),
          h('option', { value: 'true' }, t('expMisTrue')),
          h('option', { value: 'false' }, t('expMisFalse')),
        ),
        expMisJudged !== ''
          ? h('input', {
              type: 'text',
              placeholder: t('expMisNote'),
              value: expMisNote,
              style: { flex: '1', minWidth: '120px' },
              onInput: (e: { target: { value: string } }) => setExpMisNote(e.target.value),
            })
          : null,
      ),
      h(
        'div',
        { key: 'efocus', className: 'txri-cand-row' },
        h('input', {
          type: 'text',
          placeholder: t('expFocus'),
          value: expFocus,
          style: { flex: '1', minWidth: '200px' },
          onInput: (e: { target: { value: string } }) => setExpFocus(e.target.value),
        }),
      ),
      h(
        'div',
        { key: 'eb', className: 'txri-bar' },
        h(Button,
          {
            type: 'button',
            className: 'txri-primary',
            disabled: !canSubmitExp,
            onClick: () => submitExperience(),
          },
          t('expSubmit'),
        ),
        h('span', { className: 'txri-note' }, t('humanReview')),
      ),
    ),
  ]
}

function ReviewChainView(props: { t: (k: string) => string; chain: ChainData | null }): ReactNode[] {
  const { t, chain } = props
  if (!chain) return []
  const empty = chain.decisions.length === 0 && chain.proposals.length === 0 && chain.actions.length === 0
  const reconcileActions = chain.actions.filter(isReconcilePending)
  return [
    h('h4', { key: 'ct' }, t('chain')),
    reconcileActions.length > 0
      ? h(
          'div',
          { key: 'rq', className: 'txri-warnbox' },
          `${t('pendingReconcile')}: ${reconcileActions.map((a) => a.actionId).join(', ')} — ${t('noRetry')}`,
        )
      : null,
    empty ? h('p', { key: 'ce', className: 'txri-note' }, t('chainEmpty')) : null,
    chain.decisions.length > 0
      ? h(
          'table',
          { key: 'dt' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              h('th', null, t('decision')),
              h('th', null, t('decIdCol')),
              h('th', null, t('reasonLabel')),
              h('th', null, t('candidates')),
              h('th', null, t('reviewerCol')),
            ),
          ),
          h(
            'tbody',
            null,
            ...chain.decisions.map((d) =>
              h(
                'tr',
                { key: d.decisionId },
                h('td', null, h(Tag, { text: decisionTextOf(t, d.decision), tone: chainTone(d.decision) })),
                h('td', { className: 'txri-mono', title: d.decisionId }, shortDecisionId(d.decisionId)),
                h('td', null, d.reason ?? '—'),
                h('td', { className: 'txri-mono' }, d.candidateIds.join(', ')),
                h('td', { className: 'txri-mono' }, demoActorOf(t, d.reviewer)),
              ),
            ),
          ),
        )
      : null,
    chain.proposals.length > 0
      ? h(
          'div',
          { key: 'pn' },
          h('p', { className: 'txri-note' }, t('proposalNotApproval')),
          h(
            'table',
            null,
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                h('th', null, t('proposal')),
                h('th', null, t('operation')),
                h('th', null, t('behaviorObject')),
                h('th', null, t('status')),
              ),
            ),
            h(
              'tbody',
              null,
              ...chain.proposals.map((p) =>
                h(
                  'tr',
                  { key: p.proposalId },
                  h('td', { className: 'txri-mono' }, p.proposalId),
                  h('td', { className: 'txri-mono' }, p.operationId),
                  h('td', { className: 'txri-mono' }, `${behaviorDisplayOf(p.behaviorId)} → ${p.objectRef}`),
                  h('td', null, h(Tag, { text: p.status, tone: chainTone(p.status) })),
                ),
              ),
            ),
          ),
        )
      : null,
    chain.actions.length > 0
      ? h(
          'table',
          { key: 'at' },
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              h('th', null, t('action')),
              h('th', null, t('status')),
              h('th', null, t('behaviorObject')),
              h('th', null, t('connector')),
              h('th', null, t('externalRef')),
              h('th', null, t('approval')),
            ),
          ),
          h(
            'tbody',
            null,
            ...chain.actions.map((a) => {
              const recon = isReconcilePending(a)
              return h(
                'tr',
                { key: a.actionId },
                h('td', { className: 'txri-mono' }, a.actionId),
                h(
                  'td',
                  null,
                  recon
                    ? h(Tag, { text: t('pendingReconcile'), tone: 'warn' })
                    : h(Tag, { text: a.status, tone: chainTone(a.status) }),
                  connectorSimulated(a.connector) ? h(Tag, { text: t('simulated'), tone: 'warn' }) : null,
                ),
                h('td', { className: 'txri-mono' }, `${behaviorDisplayOf(a.behaviorId)} → ${a.objectRef}`),
                h(
                  'td',
                  { className: 'txri-mono' },
                  a.connector
                    ? `${a.connector.id}/${a.connector.env}${a.connector.kind ? `/${a.connector.kind}` : ''}`
                    : '—',
                ),
                h('td', { className: 'txri-mono' }, a.externalRef ?? '—'),
                h('td', { className: 'txri-mono' }, a.approvalDigest.slice(0, 12)),
              )
            }),
          ),
        )
      : null,
    h('p', { key: 'sim', className: 'txri-note' }, t('simulatedNote')),
    h('p', { key: 'hr', className: 'txri-note', title: 'humanReviewRequired=true' }, t('humanReviewFoot')),
  ]
}

function ReviewPanel(props: {
  t: (k: string) => string
  ctx: Ctx
  /** 缺口1：pendingChecks 补数重算 → 运行 tab 预填（种子/关联原 run）。 */
  onRefill?: (p: { scenarioId?: string; seedIds?: string; refillsRunId?: string; missingHint?: string }) => void
  /** 缺口1：pendingChecks 回查询 → 对象 tab 预填（类型过滤）。 */
  onQuery?: (p: { typeFilter?: string; missingHint?: string }) => void
  /** 复核决定已提交：上层页签进度 ✓ 复核。 */
  onDecided?: () => void
}) {
  const { t, ctx } = props
  const api = ctx.remote['ontoRuntime']
  const [runs, setRuns] = useState<RunRow[]>([])
  const [filter, setFilter] = useState<'all' | ReviewStatus>('pending')
  const [queueQuery, setQueueQuery] = useState('')
  const [queueLimit, setQueueLimit] = useState(80)
  const [detail, setDetail] = useState<RunDetail | null>(null)
  const [chain, setChain] = useState<ChainData | null>(null)
  // 请求序号守卫：detail/chain 取数竞态时只认最后一次请求（旧响应不落新选择）
  const [reqGuard] = useState(() => ({ n: 0 }))
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [okMsg, setOkMsg] = useState('')
  const [selectedCandidate, setSelectedCandidate] = useState('')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [decision, setDecision] = useState<'approved' | 'rejected' | 'returned' | 'submitted' | ''>('')
  const [reason, setReason] = useState('')
  // 经验回填（反馈闭环②断链 A）：复核面直接衔接经验卡（新建/回填）
  const [expNote, setExpNote] = useState<ExperienceNoteView | null>(null)
  const [expOutcome, setExpOutcome] = useState('')
  const [expReason, setExpReason] = useState('')
  const [expCounter, setExpCounter] = useState(false)
  const [expMisJudged, setExpMisJudged] = useState<'' | 'true' | 'false'>('')
  const [expMisNote, setExpMisNote] = useState('')
  const [expFocus, setExpFocus] = useState('')

  const fetchRuns = async (): Promise<void> => {
    if (!api) return
    const out = unwrap<{ runs: RunRow[] }>(await api.listReviewQueue())
    setRuns(out.runs ?? [])
  }

  const loadRuns = () => {
    if (!api) return
    void (async () => {
      setError('')
      setBusy('runs')
      try {
        await fetchRuns()
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  useEffect(() => {
    loadRuns()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!api) {
    return h('div', { className: 'txri-gov' }, h('p', { className: 'txri-err' }, 'remote.ontoRuntime missing'))
  }

  // 经验卡可缺（S5.4.2 前的旧 run）：缺卡 → null（回填面进新建模式）；
  // 网络/权限等其它错误上墙 setError，不吞成「缺卡」，也不让主流程（openRun/submitReview）失败。
  const loadExpNote = (runId: string, seq: number): Promise<ExperienceNoteView | null> =>
    Promise.resolve(api.showExperience({ runId }))
      .then((v) => unwrap<{ note: ExperienceNoteView }>(v).note)
      .catch((e: unknown) => {
        const msg = errText(e)
        if (!/not[-_ ]?found|不存在/i.test(msg) && seq === reqGuard.n) setError(msg)
        return null
      })

  // 原子切换：先清空 detail/chain，避免「新 run 证据 + 旧 run 治理链」半成功态
  const openRun = (runId: string) => {
    const seq = ++reqGuard.n
    void (async () => {
      setError('')
      setOkMsg('')
      setBusy('detail')
      setDetail(null)
      setChain(null)
      setSelectedIds([])
      setSelectedCandidate('')
      setDecision('')
      setReason('')
      setExpNote(null)
      setExpOutcome('')
      setExpReason('')
      setExpCounter(false)
      setExpMisJudged('')
      setExpMisNote('')
      setExpFocus('')
      try {
        const [detailOut, chainOut, expOut] = await Promise.all([
          Promise.resolve(api.showRun({ runId })).then((v) => unwrap<RunDetail>(v)),
          Promise.resolve(api.reviewChain({ runId })).then((v) => unwrap<ChainData>(v)),
          // 经验卡可缺（S5.4.2 前的旧 run）——缺卡不堵复核面，回填时补建；其它错误上墙（loadExpNote）
          loadExpNote(runId, seq),
        ])
        if (seq !== reqGuard.n) return
        setDetail(detailOut)
        setChain(chainOut)
        setExpNote(expOut)
        // 决定不做默认选中：评审员须显式点选 批准/驳回/退回（防勾选候选后一键默认批准）
        setDecision('')
        // 反例勾选回显当前值（回填按差异发送，可清除机械置位的反例——认定在人工）
        setExpCounter(expOut?.counterexample === true)
        const cands = detailOut.record?.result?.candidates ?? []
        // 当前查看的候选默认勾选（与候选页签高亮联动）；其余候选保持未勾选，防一键批量误批
        setSelectedIds(cands[0] !== undefined ? [cands[0].candidateId] : [])
        setSelectedCandidate(cands[0]?.candidateId ?? '')
      } catch (e) {
        if (seq !== reqGuard.n) return
        setDetail(null)
        setChain(null)
        setError(errText(e))
      } finally {
        if (seq === reqGuard.n) setBusy('')
      }
    })()
  }

  // 批准/退回须填理由（退回必带修改意见）；驳回可选
  const reasonRequired = decision !== 'rejected'
  const reasonOk = !reasonRequired || reason.trim() !== ''
  // P0-2 动作可处置门（与服务端 validateReviewDecision 同判据）：不可处置运行的「批准」
  // 禁用并如实显示原因（不吞原因、不伪造可处置；驳回/退回不受限）——服务端仍是权威校验
  const runResult = detail?.record?.result
  const disposeBlock: 'insufficient' | 'contract' | null =
    runResult?.dataStatus === 'insufficient'
      ? 'insufficient'
      : typeof runResult?.contractStatus === 'string' && runResult.contractStatus !== 'conformant'
        ? 'contract'
        : null
  const approvedBlocked = decision === 'approved' && disposeBlock !== null
  const canSubmit = !busy && decision !== '' && selectedIds.length > 0 && reasonOk && !approvedBlocked

  const submitReview = () => {
    if (!detail || !canSubmit) return
    const seq = ++reqGuard.n
    void (async () => {
      setError('')
      setOkMsg('')
      setBusy('review')
      try {
        const rec = detail.record
        const out = unwrap<{ decisionId: string; decision: string }>(
          await api.recordReviewDecision({
            runId: rec.runId,
            candidateIds: selectedIds,
            snapshotDigest: rec.datasetDigest,
            ruleFingerprint: `${rec.package.name}@${rec.package.version}`,
            decision,
            ...(reason.trim() !== '' ? { reason: reason.trim() } : {}),
          }),
        )
        props.onDecided?.()
        const reasonEcho = reason.trim()
        setOkMsg(
          `${t('reviewSubmitted')}: ${out.decisionId}（${decisionTextOf(t, out.decision)}）`
          + (reasonEcho !== '' ? ` · ${t('reasonLabel')}: ${reasonEcho}` : ''),
        )
        // 先取链再复位表单；busy 保持到全部在途工作结束（防连点重复提交同一决定）
        const [chainOut, expOut] = await Promise.all([
          Promise.resolve(api.reviewChain({ runId: rec.runId })).then((v) => unwrap<ChainData>(v)),
          // 认定→经验卡桥接（断链 A）：决定落库即补建/更新经验卡，刷新回填面；缺卡/错误不推翻已落库的决定
          loadExpNote(rec.runId, seq),
        ])
        if (seq !== reqGuard.n) return
        setChain(chainOut)
        setExpNote(expOut)
        setSelectedIds([])
        setReason('')
        setDecision('')
        // 队列静默刷新：不碰 busy（否则会提前清掉本轮 review busy）
        void fetchRuns().catch(() => { /* 刷新失败不推翻已落库的决定提示 */ })
      } catch (e) {
        if (seq !== reqGuard.n) return
        // P0-2 拒绝码上墙（双语）：REVIEW_NOT_DISPOSABLE 如实呈现；其余回退原文（不吞原因）
        const emsg = e instanceof Error ? e.message : String(e)
        setError(emsg.includes('REVIEW_NOT_DISPOSABLE') ? t('errReviewNotDisposable') : errText(e))
      } finally {
        if (seq === reqGuard.n) setBusy('')
      }
    })()
  }

  const exportAudit = () => {
    if (!detail) return
    void (async () => {
      setError('')
      setOkMsg('')
      setBusy('export')
      try {
        const out = unwrap<{ locator: string; manifestLocator: string; chainLocator?: string }>(
          await api.exportAudit({ runId: detail.record.runId }),
        )
        setOkMsg(
          `${t('exportAuditDone')}: ${[out.locator, out.chainLocator, out.manifestLocator].filter(Boolean).join(' / ')}`,
        )
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  /** 经验回填（断链 A）：缺卡新建（须 outcome）/ 有卡回填；misTransfer.by 取宿主身份（服务端覆盖）。 */
  const submitExperience = () => {
    if (!detail) return
    const seq = ++reqGuard.n
    void (async () => {
      setError('')
      setOkMsg('')
      setBusy('exp')
      try {
        const patch: Record<string, unknown> = { runId: detail.record.runId }
        if (expOutcome) patch.outcome = expOutcome
        if (expReason.trim()) patch.outcomeReason = expReason.trim()
        // counterexample：新建恒随表单；回填仅在与当前值不同时发送（patch 语义，防误清机械反例）
        const currentCounter = expNote?.counterexample === true
        if (!expNote || expCounter !== currentCounter) patch.counterexample = expCounter
        if (expMisJudged === 'true' || expMisJudged === 'false') {
          patch.misTransfer = {
            judged: expMisJudged === 'true',
            ...(expMisNote.trim() !== '' ? { note: expMisNote.trim() } : {}),
          }
        }
        if (expFocus.trim()) {
          patch.reviewFocus = expFocus.split(',').map((s) => s.trim()).filter(Boolean)
        }
        const out = unwrap<{ note: ExperienceNoteView; created: boolean; humanReviewRequired: true }>(
          await api.annotateExperience(patch),
        )
        if (seq !== reqGuard.n) return
        setExpNote(out.note)
        setOkMsg(`${t('expSaved')}（${out.created ? t('expCreated') : t('expBackfilled')}）`)
        setExpMisJudged('')
        setExpMisNote('')
      } catch (e) {
        if (seq !== reqGuard.n) return
        setError(errText(e))
      } finally {
        if (seq === reqGuard.n) setBusy('')
      }
    })()
  }

  const candStatuses = candidateStatusMap(t, chain, detail)
  return h(
    'div',
    { className: 'txri-gov' },
    h('span', { className: 'txri-sr' }, 'humanReviewRequired=true'),
    h('h3', null, t('reviewTitle')),
    h('div', { className: 'txri-bar', style: { alignItems: 'center' } },
      h('p', { className: 'txri-sub', style: { margin: 0 } }, t('reviewSubtitle')),
      h('span', { className: 'tag human', 'data-e2e': 'review-human-review' }, t('humanReview')),
    ),
    error ? h('p', { className: 'txri-err' }, `${t('error')}: ${error}`) : null,
    h(
      'div',
      { className: 'txri-layout' },
      h('div', { className: 'txri-panel' }, ...ReviewListView({
        t, runs, filter, setFilter, busy, detail, loadRuns, openRun,
        query: queueQuery, setQuery: setQueueQuery, limit: queueLimit, setLimit: setQueueLimit,
      })),
      h(
        'div',
        { className: 'txri-panel' },
        ...ReviewEvidenceView({
          t, detail, selectedCandidate, setSelectedCandidate, onPickCandidate: (id: string) => { setSelectedCandidate(id); setSelectedIds((prev) => (prev.includes(id) ? prev : [...prev, id])) }, candidateStatuses: candStatuses, section: 'summary', onRefill: props.onRefill, onQuery: props.onQuery,
        }),
        ...ReviewFormView({
          t, detail, selectedIds, setSelectedIds, candidateStatuses: candStatuses, decision, setDecision, reason, setReason, reasonRequired,
          canSubmit, submitReview, exportAudit, busy, reasonOk, approvedBlocked, disposeBlock, okMsg,
        }),
        ...ReviewEvidenceView({
          t, detail, selectedCandidate, setSelectedCandidate, onPickCandidate: (id: string) => { setSelectedCandidate(id); setSelectedIds((prev) => (prev.includes(id) ? prev : [...prev, id])) }, candidateStatuses: candStatuses, section: 'detail', onRefill: props.onRefill, onQuery: props.onQuery,
        }),
        ...ReviewExperienceView({
          t, detail, expNote, expOutcome, setExpOutcome, expReason, setExpReason, expCounter, setExpCounter,
          expMisJudged, setExpMisJudged, expMisNote, setExpMisNote, expFocus, setExpFocus, busy,
          submitExperience,
        }),
        ...ReviewChainView({ t, chain }),
      ),
    ),
  )
}

/* ── 动作面（issue #30 WP-C）：仅获准候选 → 提案 → 系统批准卡 → 执行 → 对账 ── */

interface ProposalRow {
  proposalId: string
  decisionId: string
  candidateId: string
  behaviorId: string
  objectRef: string
  operationId: string
  status: string
  /** 提案绑定载荷（执行须与提案一致——指纹不符 fail-closed）。 */
  payload: Record<string, unknown>
}

interface ApprovalCardState {
  challengeId: string
  contextDigest: string
  expiresAt: string
  proposalId?: string
  decisionId?: string
  candidateId?: string
  behaviorId: string
  objectRef: string
  payload: Record<string, unknown>
  operationId?: string
  connector: { id: string; env: string; kind?: string }
}

function parsePayloadOf(payloadText: string, t: (k: string) => string): Record<string, unknown> {
  try {
    const v = JSON.parse(payloadText) as unknown
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('not object')
    return v as Record<string, unknown>
  } catch {
    throw new Error(t('payloadInvalid'))
  }
}

// ① 控件推导（吸收 OMF §8.3）：载荷字段派生控件读写——payloadText 仍是唯一事实源。
function payloadObjOf(payloadText: string): Record<string, unknown> {
  try {
    const v = JSON.parse(payloadText) as unknown
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  } catch {
    // 非法 JSON 时派生表单读空对象，不覆盖用户正在编辑的原文
  }
  return {}
}

interface ActionFieldControlProps {
  t: (k: string) => string
  f: UiMapBehavior['fields'][number]
  payload: Record<string, unknown>
  knownRefs: string[]
  busy: string
  popupField: string
  setPopupField: (v: string) => void
  setPayloadField: (name: string, value: unknown) => void
}

function ActionFieldControl(props: ActionFieldControlProps): ReactNode {
  const { t, f, payload, knownRefs, busy, popupField, setPopupField, setPayloadField } = props
  const v = payload[f.name]
  const sizeStyle = f.control === 'CHECKBOX'
    ? ({ width: 'auto' } as const)
    : ({ width: '100%', boxSizing: 'border-box' as const })
  switch (f.control) {
    case 'CHECKBOX':
      return h('input', {
        type: 'checkbox',
        style: sizeStyle,
        checked: v === true,
        disabled: busy !== '',
        onChange: (e: { target: { checked: boolean } }) => setPayloadField(f.name, e.target.checked),
      })
    case 'NUMBER':
      return h('input', {
        type: 'number',
        style: sizeStyle,
        value: typeof v === 'number' ? String(v) : '',
        disabled: busy !== '',
        onInput: (e: { target: { value: string } }) =>
          setPayloadField(f.name, e.target.value === '' ? undefined : Number(e.target.value)),
      })
    case 'DATEPICKER':
      return h('input', {
        type: 'date',
        style: sizeStyle,
        value: typeof v === 'string' ? v : '',
        disabled: busy !== '',
        onInput: (e: { target: { value: string } }) =>
          setPayloadField(f.name, e.target.value === '' ? undefined : e.target.value),
      })
    case 'TEXTAREA':
      // 备注类占整行（§8.4 fullRowTypes）；分支不落 default 文本框——控件映射全量兑现
      return h('textarea', {
        style: { ...sizeStyle, minHeight: '56px', resize: 'vertical' },
        value: typeof v === 'string' ? v : '',
        disabled: busy !== '',
        onInput: (e: { target: { value: string } }) =>
          setPayloadField(f.name, e.target.value === '' ? undefined : e.target.value),
      })
    case 'POPUP_SELECT': {
      // 弹窗选择（§8.3 ref→POPUP_SELECT）：input 手输兜底不动（语义/交互零变化），
      // 「选择」按钮弹真浮层点选已知实例引用（refTypes 过滤；裸 id 引用无法判型放行）
      const pool = knownRefs.filter(
        (r) => f.refTypes === undefined || !r.includes(':') || f.refTypes.some((t) => r.startsWith(`${t}:`)),
      )
      const open = popupField === f.name
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
        typeof v === 'string' && v.includes(':')
          ? h('div', { className: 'txri-strong', style: { fontSize: '12.5px' }, title: v, 'data-e2e': 'ref-friendly' }, objectDisplayOf(v))
          : null,
        h(
          'div',
          { style: { display: 'flex', gap: '4px' } },
          h('input', {
            type: 'text',
            list: `refs-${f.name}`,
            style: { ...sizeStyle, flex: '1', minWidth: '0' },
            value: typeof v === 'string' ? v : '',
            disabled: busy !== '',
            onInput: (e: { target: { value: string } }) =>
              setPayloadField(f.name, e.target.value === '' ? undefined : e.target.value),
          }),
          h(Button,
            {
              type: 'button',
              disabled: busy !== '',
              'data-e2e': `popup-pick-${f.name}`,
              onClick: () => setPopupField(open ? '' : f.name),
            },
            t('popupPick'),
          ),
        ),
        h(
          'datalist',
          { id: `refs-${f.name}` },
          ...pool.map((r) => h('option', { key: r, value: r })),
        ),

        // 选项池空态显式化（断链显式化）：refTypes 过滤后无可选实例（类型暂无实例/外部类型）
        // 不得静默空池——出提示，手输兜底照旧
        f.refTypes !== undefined && pool.length === 0
          ? h('span', { style: { fontSize: '10px', color: '#b26a00' } }, `${t('popupPoolEmpty')} [${f.refTypes.join(', ')}]`)
          : null,
        // 真弹窗选择器：点遮罩/关闭按钮收起；点项写入字段值并关闭；空池浮层内同样显式提示
        open
          ? h(
              'div',
              {
                'data-e2e': `popup-mask-${f.name}`,
                style: { position: 'fixed', inset: '0', background: 'rgba(0,0,0,0.25)', zIndex: 60 },
                onClick: () => setPopupField(''),
              },
              h(
                'div',
                {
                  'data-e2e': `popup-panel-${f.name}`,
                  style: {
                    position: 'absolute',
                    top: '15%',
                    left: '50%',
                    transform: 'translateX(-50%)',
                    background: '#fff',
                    border: '1px solid #ccc',
                    borderRadius: '6px',
                    padding: '10px',
                    minWidth: '240px',
                    maxHeight: '60vh',
                    overflow: 'auto',
                    boxShadow: '0 4px 16px rgba(0,0,0,0.2)',
                  },
                  onClick: (e: { stopPropagation(): void }) => e.stopPropagation(),
                },
                h(
                  'div',
                  { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '6px' } },
                  h('span', { style: { fontWeight: '600', fontSize: '12px' } }, t('popupPick')),
                  h(Button,
                    { type: 'button', 'data-e2e': `popup-close-${f.name}`, onClick: () => setPopupField('') },
                    t('popupClose'),
                  ),
                ),
                pool.length === 0
                  ? h(
                      'p',
                      { style: { fontSize: '11px', color: '#b26a00', margin: '0' } },
                      `${t('popupPoolEmpty')}${f.refTypes !== undefined ? ` [${f.refTypes.join(', ')}]` : ''}`,
                    )
                  : h(
                      'ul',
                      { style: { listStyle: 'none', margin: '0', padding: '0' } },
                      ...pool.map((r) =>
                        h(
                          'li',
                          { key: r },
                          h(Button,
                            {
                              type: 'button',
                              'data-e2e': `popup-item-${f.name}`,
                              style: { width: '100%', textAlign: 'left', cursor: 'pointer' },
                              onClick: () => {
                                setPayloadField(f.name, r)
                                setPopupField('')
                              },
                            },
                            r,
                          ),
                        ),
                      ),
                    ),
              ),
            )
          : null,
      )
    }
    default:
      return h('input', {
        type: 'text',
        style: sizeStyle,
        value: typeof v === 'string' || typeof v === 'number' ? String(v) : '',
        disabled: busy !== '',
        onInput: (e: { target: { value: string } }) =>
          setPayloadField(f.name, e.target.value === '' ? undefined : e.target.value),
      })
  }
}

interface ActionFieldsViewProps {
  t: (k: string) => string
  uiBehavior: UiMapBehavior | undefined
  uiLayout: (typeof UI_MAP)['layouts']['SINGLE_FORM']
  payloadText: string
  knownRefs: string[]
  busy: string
  popupField: string
  setPopupField: (v: string) => void
  setPayloadField: (name: string, value: unknown) => void
}

function ActionFieldsView(props: ActionFieldsViewProps): ReactNode[] {
  const { t, uiBehavior, uiLayout, payloadText, knownRefs, busy, popupField, setPopupField, setPayloadField } = props
  if (uiBehavior === undefined || uiBehavior.fields.length === 0) return []
  const payload = payloadObjOf(payloadText)
  const cells: ReactNode[] = []
  for (const f of uiBehavior.fields) {
    // 备注类占整行（§8.4 fullRowTypes）：label 与控件各占整行
    const fullRow = uiLayout.fullRowTypes.includes(f.control)
    const spanStyle = fullRow ? ({ gridColumn: '1 / -1' } as const) : {}
    cells.push(
      h(
        'label',
        {
          key: `l-${f.name}`,
          title: `${f.name}（technical key）`,
          style: { textAlign: fullRow ? 'left' : uiLayout.labelAlign, alignSelf: 'center', fontSize: '12px', color: 'var(--txri-ink-2)', ...spanStyle },
        },
        `${fieldLabelOf(t, f.name)}${f.required ? ' *' : ''}`,
      ),
    )
    cells.push(h('div', { key: `c-${f.name}`, style: spanStyle }, ActionFieldControl({
      t, f, payload, knownRefs, busy, popupField, setPopupField, setPayloadField,
    })))
  }
  const requiredLabels = uiBehavior.fields.filter((f) => f.required).map((f) => fieldLabelOf(t, f.name))
  return [
    h(
      'div',
      {
        key: 'fields',
        'data-e2e': 'uimap-form',
        style: {
          display: 'grid',
          // 每字段占「label 自动宽 + 控件 1fr」两列——列对数 = controlsPerRow（兑现每行 N 控件）
          gridTemplateColumns: `repeat(${uiLayout.controlsPerRow}, auto minmax(0, 1fr))`,
          columnGap: '12px',
          rowGap: '6px',
          margin: '8px 0',
          alignItems: 'start',
        },
      },
      ...cells,
    ),
    h(
      'p',
      { key: 'fhint', className: 'txri-note', 'data-e2e': 'field-required-hint' },
      `${t('actionRequiredHint').replace('{fields}', requiredLabels.join(' / ') || '—')} · ${t('fieldMetaHint')}`,
    ),
  ]
}

interface ActionFormViewProps {
  t: (k: string) => string
  decisions: ChainData['decisions']
  decisionId: string
  setDecisionId: (v: string) => void
  candidateId: string
  onCandidateChange: (id: string) => void
  busy: string
  behaviorId: string
  setBehaviorId: (v: string) => void
  objectRef: string
  setObjectRef: (v: string) => void
  objectOptions: string[]
  payloadText: string
  setPayloadText: (v: string) => void
  hasDraftButton: boolean
  saveDraft: () => void
  createProposal: () => void
  fields: ReactNode[]
}

function ActionFormView(props: ActionFormViewProps): ReactNode[] {
  const { t, decisions, decisionId, setDecisionId, candidateId, onCandidateChange, busy,
    behaviorId, setBehaviorId, objectRef, setObjectRef, objectOptions, payloadText, setPayloadText,
    hasDraftButton, saveDraft, createProposal, fields } = props
  return [
  h('h4', { key: 'ft' }, t('actionForm')),
  h('p', { key: 'fn', className: 'txri-note' }, t('actionOnlyApproved')),
  h('p', { key: 'fd', className: 'txri-note' }, t('actionFormDesc')),
  h(
    'div',
    { key: 'f1', className: 'txri-cand-row' },
    h('label', null, `${t('actionDecisionSource')}: `),
    h(
      'select',
      {
        value: decisionId,
        disabled: busy !== '',
        onChange: (e: { target: { value: string } }) => {
          setDecisionId(e.target.value)
          const d = decisions.find((x) => x.decisionId === e.target.value)
          onCandidateChange(d?.candidateIds[0] ?? '')
        },
      },
      ...decisions
        .filter((d) => d.decision === 'approved')
        .map((d) => h(
          'option',
          { key: d.decisionId, value: d.decisionId },
          `${d.candidateIds.map((c) => objectDisplayOf(c)).join(' / ') || '—'} · ${decisionTextOf(t, d.decision)}${d.reviewer ? ` · ${demoActorOf(t, d.reviewer)}` : ''}`,
        )),
    ),
    h('label', null, `${t('actionTarget')}: `),
    h(
      'select',
      {
        value: candidateId,
        disabled: busy !== '',
        onChange: (e: { target: { value: string } }) => onCandidateChange(e.target.value),
      },
      ...(decisions.find((d) => d.decisionId === decisionId)?.candidateIds ?? []).map((c) =>
        h('option', { key: c, value: c }, c),
      ),
    ),
  ),
  h(
    'div',
    { key: 'f2', className: 'txri-cand-row' },
    h('label', null, `${t('behaviorObject')}: `),
    h('select', {
      'data-e2e': 'action-behavior',
      'aria-label': t('behaviorObject'),
      value: behaviorId,
      disabled: busy !== '',
      onChange: (e: { target: { value: string } }) => setBehaviorId(e.target.value),
    },
      h('option', { value: '' }, t('chooseBehavior')),
      ...BEHAVIOR_OPTIONS.map((b) => h('option', { key: b.id, value: b.id }, b.name)),
      ...(behaviorId !== '' && !BEHAVIOR_OPTIONS.some((b) => b.id === behaviorId)
        ? [h('option', { key: behaviorId, value: behaviorId }, behaviorId)]
        : []),
    ),
    h('select', {
      'data-e2e': 'action-object',
      'aria-label': t('objectRef'),
      value: objectRef,
      disabled: busy !== '',
      onChange: (e: { target: { value: string } }) => setObjectRef(e.target.value),
    },
      h('option', { value: '' }, t('chooseObject')),
      ...objectOptions.map((r) => h('option', { key: r, value: r, title: r }, objectDisplayOf(r))),
      ...(objectRef !== '' && !objectOptions.includes(objectRef)
        ? [h('option', { key: objectRef, value: objectRef }, objectRef)]
        : []),
    ),
  ),
  ...fields,
  h('details', { key: 'f3', className: 'txri-json-adv' },
    h('summary', null, t('rawPayload')),
    h('textarea', {
      className: 'txri-mono',
      rows: 4,
      style: { width: '100%', boxSizing: 'border-box' as const },
      value: payloadText,
      disabled: busy !== '',
      onChange: (e: { target: { value: string } }) => setPayloadText(e.target.value),
    }),
  ),
  ...(hasDraftButton
    ? [h('p', { key: 'f3n', className: 'txri-note' }, t('draftNote'))]
    : []),
  h(
    'div',
    { key: 'f4', className: 'txri-bar' },
    ...(hasDraftButton
      ? [
          h(Button,
            {
              key: 'draft',
              type: 'button',
              disabled: !!busy,
              'data-e2e': 'save-draft',
              onClick: () => saveDraft(),
            },
            t('saveDraft'),
          ),
        ]
      : []),
    h(Button,
      {
        type: 'button',
        className: 'txri-primary',
        disabled: !!busy || !decisionId || !candidateId || behaviorId === '' || objectRef === '',
        onClick: () => createProposal(),
      },
      t('createProposal'),
    ),
  ),
  ]
}

interface ActionCardViewProps {
  error?: string
  t: (k: string) => string
  prep: ApprovalCardState | null
  busy: string
  confirmExecute: () => void
  setPrep: (v: ApprovalCardState | null) => void
  onReReview?: () => void
}

function ActionCardView(props: ActionCardViewProps): ReactNode[] {
  const { t, prep, busy, confirmExecute, setPrep, error, onReReview } = props
  if (!prep) return []
  const expired = Date.now() > Date.parse(prep.expiresAt)
  const minsLeft = Math.max(0, Math.ceil((Date.parse(prep.expiresAt) - Date.now()) / 60000))
  const simulated = connectorSimulated(prep.connector)
  const behaviorName = UI_MAP.behaviors[prep.behaviorId]?.name ?? prep.behaviorId
  const payloadRows = Object.entries(prep.payload ?? {})
  const denied = error !== undefined && error.includes('DISPATCH_RECHECK_FAILED')
  return [
    h(
      'div',
      {
        key: 'card',
        className: 'txri-card txri-callout txri-callout-warning txri-approval-card',
        'data-e2e': 'approval-card',
        style: { scrollMarginTop: '64px' },
      },
      h(
        'div',
        { className: 'txri-approval-head' },
        h('h4', null, t('approvalCard')),
        simulated ? h('span', { className: 'tag warn', 'data-e2e': 'approval-simulated-badge' }, t('simulated')) : null,
        denied
          ? h('span', { className: 'tag err', 'data-e2e': 'approval-denied-badge' }, t('approvalDeniedBadge'))
          : expired
            ? h('span', { className: 'tag err', 'data-e2e': 'approval-expired' }, t('expired'))
            : h('span',
                { className: `tag ${minsLeft < 2 ? 'err' : 'warn'}`, 'data-e2e': 'approval-countdown', title: prep.expiresAt },
                t('expiresBadge').replace('{t}', fmtLocalTime(prep.expiresAt).slice(11, 16)).replace('{n}', String(minsLeft))),
      ),
      h('p', { className: 'txri-note' }, denied ? t('approvalDeniedNote') : t('approvalCardNote')),
      h(
        'div',
        { className: 'txri-approval-summary' },
        h('div', null, `${t('behaviorObject')}: ${behaviorName} → ${objectDisplayOf(prep.objectRef)}`),
        prep.decisionId !== undefined || prep.candidateId !== undefined
          ? h('div', { title: prep.decisionId },
              `${t('approvalSource')}: ${prep.decisionId !== undefined ? shortDecisionId(prep.decisionId) : ''}`,
              prep.candidateId !== undefined && prep.candidateId !== '' ? h('span', { className: 'txri-note' }, ` · ${prep.candidateId}`) : null)
          : null,
        prep.proposalId !== undefined || prep.operationId !== undefined
          ? h('div', { className: 'txri-note txri-mono', title: `${prep.proposalId ?? ''} · ${prep.operationId ?? ''}` },
              [
                prep.proposalId !== undefined ? `${t('pendingProposals')}: ${shortRef(prep.proposalId)}` : '',
                prep.operationId !== undefined ? `${t('operation')}: ${shortRef(prep.operationId)}` : '',
              ].filter((s) => s !== '').join(' · '))
          : null,
        h('div', null, `${t('connector')}: ${simulated ? t('simulatedConnector') : `${prep.connector.id}/${prep.connector.env}`}`),
      ),
      payloadRows.length > 0
        ? h(
            'table',
            { className: 'txri-kv txri-approval-fields' },
            h('tbody', null, ...payloadRows.map(([k, v]) => h(
              'tr',
              { key: k },
              h('td', null, fieldLabelOf(t, k)),
              h('td', null, fmtPayloadValue(t, v)),
            ))),
          )
        : null,
      h(
        'details',
        { className: 'txri-json-adv' },
        h('summary', null, t('rawPayload')),
        h('pre', { className: 'txri-mono', style: { margin: '6px 0', whiteSpace: 'pre-wrap' as const } }, JSON.stringify(prep.payload, null, 2)),
      ),
      // 挑战摘要与操作号收入技术详情：决策面只留业务摘要；核验时可展开（完整有效期见倒计时徽章 title）
      h(
        'details',
        { className: 'txri-json-adv', 'data-e2e': 'approval-tech' },
        h('summary', null, t('approvalTechSummary')),
        prep.operationId !== undefined
          ? h('div', { className: 'txri-note txri-mono' }, `${t('operation')}: ${prep.operationId}`)
          : null,
        h(
          'div',
          { className: 'txri-approval-proof txri-note txri-mono' },
          `${t('challenge')}: ${prep.challengeId} · ${t('contextDigest')}: `,
          h('code', { title: prep.contextDigest }, prep.contextDigest),
        ),
      ),
      error === undefined
        ? null
        : denied
          ? h(
              'div',
              { className: 'txri-err txri-card-err', role: 'alert', 'data-e2e': 'execute-denied' },
              h('div', { style: { fontWeight: 650 } }, t('executeDeniedTitle')),
              h('div', { style: { marginTop: '4px' } }, t('executeDeniedNext')),
              h(
                'div',
                { className: 'txri-bar', style: { marginTop: '8px' } },
                onReReview
                  ? h(Button, { type: 'button', onClick: () => { setPrep(null); onReReview() } }, t('reReviewBtn'))
                  : null,
                h(Button, { type: 'button', onClick: () => setPrep(null) }, t('newProposalBtn')),
              ),
              h(
                'details',
                { className: 'txri-json-adv', 'data-e2e': 'execute-denied-tech' },
                h('summary', null, t('deniedTechDetail')),
                h('pre', { className: 'txri-mono', style: { margin: '6px 0', whiteSpace: 'pre-wrap' as const, color: 'var(--txri-err)' } }, error),
              ),
            )
          : h('div', { className: 'txri-err txri-card-err', role: 'alert' }, `${t('error')}: ${error}`),
      denied
        ? null
        : h(
            'div',
            { className: 'txri-bar' },
            h(Button,
              {
                type: 'button',
                className: 'txri-primary',
                disabled: !!busy || expired,
                onClick: () => confirmExecute(),
              },
              busy === 'execute' ? t('executing') : t('confirmExecute'),
            ),
            h(Button, { type: 'button', disabled: !!busy, onClick: () => setPrep(null) }, t('cancel')),
          ),
    ),
  ]
}

interface ActionProposalsViewProps {
  t: (k: string) => string
  pendingProposals: ProposalRow[]
  busy: string
  setBehaviorId: (v: string) => void
  setObjectRef: (v: string) => void
  openApprovalCard: (proposal?: ProposalRow) => void
  /** 审批卡已打开的提案号：对应行按钮置灰改文案，避免同屏重复入口。 */
  activeProposalId?: string
}

function ActionProposalsView(props: ActionProposalsViewProps): ReactNode[] {
  const { t, pendingProposals, busy, setBehaviorId, setObjectRef, openApprovalCard } = props
  return [
  h('h4', { key: 'pt' }, t('pendingProposals')),
  pendingProposals.length === 0
    ? h('p', { key: 'pe', className: 'txri-note' }, t('pendingProposalsEmpty'))
    : h(
        'table',
        { key: 'ptbl' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', null, t('behaviorObject')),
            h('th', null, t('proposal')),
            h('th', null, ''),
          ),
        ),
        h(
          'tbody',
          null,
          ...pendingProposals.map((p) =>
            h(
              'tr',
              { key: p.proposalId },
              h('td', null, `${behaviorDisplayOf(p.behaviorId)} → ${objectDisplayOf(p.objectRef)}`),
              h(
                'td',
                null,
                h('div', { className: 'txri-mono', title: p.proposalId }, shortRef(p.proposalId)),
                h('div', { className: 'txri-note txri-mono', title: p.operationId }, `${t('operation')}: ${shortRef(p.operationId)}`),
              ),
              h(
                'td',
                null,
                (() => {
                  const active = props.activeProposalId !== undefined && props.activeProposalId === p.proposalId
                  return h(Button,
                    {
                      type: 'button',
                      className: active ? '' : 'txri-primary',
                      disabled: !!busy || active,
                      title: active ? t('approvalCardOpenHint') : undefined,
                      onClick: () => {
                        setBehaviorId(p.behaviorId)
                        setObjectRef(p.objectRef)
                        openApprovalCard(p)
                      },
                    },
                    active ? t('approvalCardOpen') : t('approveExecute'),
                  )
                })(),
              ),
            ),
          ),
        ),
      ),
  ]
}

interface ActionActionsViewProps {
  t: (k: string) => string
  actions: ChainData['actions']
  busy: string
  reconcile: (actionId: string) => void
}

function ActionActionsView(props: ActionActionsViewProps): ReactNode[] {
  const { t, actions, busy, reconcile } = props
  if (actions.length === 0) return []
  return [
    h('h4', { key: 'at' }, t('chain')),
    h(
      'table',
      { key: 'atbl' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          h('th', null, t('action')),
          h('th', null, t('status')),
          h('th', null, t('behaviorObject')),
          h('th', null, t('connector')),
          h('th', null, t('externalRef')),
          h('th', null, ''),
        ),
      ),
      h(
        'tbody',
        null,
        ...actions.map((a) => {
          const needReconcile = a.status === 'unknown' || a.status === 'dispatched' || a.phase === 'dispatched'
          return h(
            'tr',
            { key: a.actionId },
            h('td', null, h('span', { className: 'txri-mono', title: a.actionId, style: { fontSize: '11px', color: 'var(--txri-ink-3)' } }, shortRef(a.actionId))),
            (() => {
              const sim = connectorSimulated(a.connector)
              const st = (a.error ?? '').includes('DISPATCH_RECHECK_FAILED')
                ? { text: t('actionDeniedInvalid'), tone: 'err' as const }
                : actionStatusOf(t, a.status, sim)
              return h(
                'td',
                null,
                needReconcile
                  ? h(Tag, { text: t('pendingReconcile'), tone: 'warn' })
                  : h(Tag, { text: st.text, tone: st.tone, ...(a.status !== 'succeeded' && a.status !== 'failed' ? { title: a.status } : {}) }),
              )
            })(),
            h('td', null, `${behaviorDisplayOf(a.behaviorId)} → ${objectDisplayOf(a.objectRef)}`),
            h('td', null, connectorDisplayOf(t, a.connector)),
            h('td', { className: 'txri-mono', title: a.externalRef ?? '' }, a.externalRef === undefined ? '—' : shortRef(a.externalRef)),
            h(
              'td',
              null,
              needReconcile
                ? h(Button,
                    { type: 'button', disabled: !!busy, onClick: () => reconcile(a.actionId) },
                    t('reconcile'),
                  )
                : null,
            ),
          )
        }),
      ),
    ),
    h('p', { key: 'hr', className: 'txri-note' }, t('humanReviewFoot')),
  ]
}

interface ActionFormMeta {
  decisions: ChainData['decisions']
  proposals: ProposalRow[]
  actions: ChainData['actions']
  pendingProposals: ProposalRow[]
  uiBehavior: UiMapBehavior | undefined
  uiLayout: (typeof UI_MAP)['layouts']['SINGLE_FORM']
  hasDraftButton: boolean
  knownRefs: string[]
}

function actionFormMetaOf(chain: ChainData | null, behaviorId: string, objectRef: string): ActionFormMeta {
  const decisions = chain?.decisions ?? []
  const proposals = (chain?.proposals ?? []) as ProposalRow[]
  const actions = chain?.actions ?? []
  // 最新提案置顶（旧会话遗留 pending 不抢占「批准执行」首个入口）
  const pendingProposals = proposals.filter((p) => p.status === 'pending').reverse()
  // ①②⑥ 吸收 OMF v9 §8：派生控件表单（§8.3 类型→控件映射 + §8.4 布局默认）+ 审批双按钮（§8.5）
  const uiBehavior = UI_MAP.behaviors[behaviorId]
  const uiLayout = UI_MAP.layouts.SINGLE_FORM
  const hasDraftButton = (uiBehavior?.approval?.buttons ?? []).some((b) => b.id === 'DRAFT')
  // POPUP_SELECT 选项池（§8.3 弹窗选择）：本面板已知实例引用（主对象/提案/动作），refTypes 过滤
  const knownRefs = [
    ...new Set(
      [objectRef, ...proposals.map((p) => p.objectRef), ...actions.map((a) => a.objectRef)].filter(
        (s): s is string => typeof s === 'string' && s !== '',
      ),
    ),
  ]
  return { decisions, proposals, actions, pendingProposals, uiBehavior, uiLayout, hasDraftButton, knownRefs }
}

function ActionPanel(props: { t: (k: string) => string; ctx: Ctx; prefill?: string; onGoReview?: () => void }) {
  const { t, ctx, prefill, onGoReview } = props
  const api = ctx.remote['ontoRuntime']
  const [runs, setRuns] = useState<RunRow[]>([])
  const [runId, setRunId] = useState('')
  const [runFilter, setRunFilter] = useState('')
  const [chain, setChain] = useState<ChainData | null>(null)
  // 请求序号守卫：快速切换 run 时旧 reviewChain 响应不覆盖新选择
  const [reqGuard] = useState(() => ({ n: 0 }))
  const [decisionId, setDecisionId] = useState('')
  const [candidateId, setCandidateId] = useState('')
  const [behaviorId, setBehaviorId] = useState('')
  const [objectRef, setObjectRef] = useState('')
  const [runCands, setRunCands] = useState<Array<{ candidateId: string; objectRef: string }>>([])
  const firstRefType = (() => {
    for (const b of Object.values(UI_MAP.behaviors)) {
      for (const f of b.fields ?? []) {
        if (Array.isArray(f.refTypes) && f.refTypes.length > 0) return f.refTypes[0]
      }
    }
    return Object.keys(UI_MAP.objects)[0] ?? ''
  })()
  const refOf = (raw: string): string => (raw === '' || raw.includes(':') || firstRefType === '' ? raw : `${firstRefType}:${raw}`)
  const [payloadText, setPayloadText] = useState('{}')
  const [prep, setPrep] = useState<ApprovalCardState | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [okMsg, setOkMsg] = useState('')
  const [okTone, setOkTone] = useState<'ok' | 'warn' | 'err'>('ok')
  // POPUP_SELECT 真弹窗（§8.3）：当前打开选择器的字段名（''=全部关闭）
  const [popupField, setPopupField] = useState('')

  // ⑥ 草稿/提交分离（吸收 OMF §8.5）：草稿只存本地、不进审批入口；恢复在预填之前声明，
  // 对象视图「按对象发起动作」的预填优先于本地草稿。
  useEffect(() => {
    try {
      const raw = localStorage.getItem(`${NS}.action-draft`)
      if (raw !== null) {
        const d = JSON.parse(raw) as { behaviorId?: string; objectRef?: string; payloadText?: string }
        if (typeof d.behaviorId === 'string' && d.behaviorId !== '') setBehaviorId(d.behaviorId)
        if (typeof d.objectRef === 'string' && d.objectRef !== '') setObjectRef(d.objectRef)
        if (typeof d.payloadText === 'string' && d.payloadText !== '') setPayloadText(d.payloadText)
      }
    } catch {
      // 草稿损坏不阻断
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 对象视图「按对象发起动作」→ 预填锚点对象
  useEffect(() => {
    if (prefill !== undefined && prefill !== '') {
      setObjectRef(prefill)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill])

  const loadRuns = () => {
    if (!api) return
    void (async () => {
      setError('')
      try {
        const out = unwrap<{ runs: RunRow[] }>(await api.listReviewQueue())
        // 仅已批准 run 可动作（仅获准候选）
        const approved = (out.runs ?? []).filter((r) => r.reviewStatus === 'approved')
        setRuns(approved)
        setRunId((prev) => (prev !== '' && approved.some((r) => r.runId === prev) ? prev : (approved[0]?.runId ?? '')))
      } catch (e) {
        setError(errText(e))
      }
    })()
  }

  const loadChain = (id: string, opts?: { keepError?: boolean }) => {
    if (!api || id === '') return
    const seq = ++reqGuard.n
    void (async () => {
      if (!opts?.keepError) setError('')
      try {
        const [out, runOut] = await Promise.all([
          Promise.resolve(api.reviewChain({ runId: id })).then((v) => unwrap<ChainData>(v)),
          Promise.resolve(api.showRun({ runId: id }))
            .then((v) => unwrap<{ record?: { result?: { candidates?: Array<{ candidateId: string; objectRef: string }> } } }>(v))
            .catch(() => null),
        ])
        if (seq !== reqGuard.n) return
        const cands = (runOut?.record?.result?.candidates ?? []).map((c) => ({ candidateId: c.candidateId, objectRef: c.objectRef }))
        setRunCands(cands)
        setChain(out)
        const approvedDec = [...out.decisions].reverse().find((d) => d.decision === 'approved')
        const firstId = approvedDec?.candidateIds[0] ?? ''
        setDecisionId(approvedDec?.decisionId ?? '')
        setCandidateId(firstId)
        const c0 = cands.find((c) => c.candidateId === firstId) ?? (cands.length === 1 ? cands[0] : undefined)
        if (c0 !== undefined) {
          const ref = refOf(c0.objectRef)
          setObjectRef((prev) => (prev !== '' ? prev : ref))
        }
      } catch (e) {
        if (seq !== reqGuard.n) return
        if (!opts?.keepError) setError(errText(e))
      }
    })()
  }

  useEffect(() => {
    loadRuns()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    setPrep(null)
    setOkMsg('')
    loadChain(runId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId])

  if (!api) {
    return h('div', { className: 'txri-gov' }, h('p', { className: 'txri-err' }, 'remote.ontoRuntime missing'))
  }

  const setPayloadField = (name: string, value: unknown): void => {
    let base: Record<string, unknown>
    try {
      base = parsePayloadOf(payloadText, t)
    } catch (e) {
      // 写路径同样不覆盖用户正在编辑的非法 JSON原文
      setError(errText(e))
      return
    }
    const next = { ...base }
    if (value === undefined) delete next[name]
    else next[name] = value
    setPayloadText(JSON.stringify(next, null, 2))
  }

  // ⑥ 双按钮之「保存草稿」：只存本地，不产生提案、不进审批入口（提交才接审批链）。
  const saveDraft = (): void => {
    try {
      localStorage.setItem(`${NS}.action-draft`, JSON.stringify({ behaviorId, objectRef, payloadText }))
      setOkTone('ok')
      setOkMsg(t('draftSaved'))
    } catch (e) {
      setError(errText(e))
    }
  }

  const createProposal = () => {
    void (async () => {
      setError('')
      setOkMsg('')
      setBusy('propose')
      setPrep(null)
      try {
        const payload = parsePayloadOf(payloadText, t)
        const out = unwrap<{ proposalId: string; operationId: string }>(
          await api.createActionProposal({
            decisionId,
            runId,
            candidateId,
            name: PKG_NAME,
            version: PKG_VERSION,
            behaviorId,
            objectRef,
            payload,
          }),
        )
        setOkMsg(`${t('proposalCreated')}: ${shortRef(out.proposalId)} (${t('operation')}: ${shortRef(out.operationId)})`)
        // ⑥ 提交=消费草稿：立提案成功后失效本地草稿，防已提交内容被恢复成未提交草稿
        localStorage.removeItem(`${NS}.action-draft`)
        loadChain(runId)
      } catch (e) {
        // P0-2 拒绝码上墙（双语）：PROPOSAL_NOT_DISPOSABLE 如实呈现；其余回退原文（不吞原因）
        const emsg = e instanceof Error ? e.message : String(e)
        setError(emsg.includes('PROPOSAL_NOT_DISPOSABLE') ? t('errProposalNotDisposable') : errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  /** 批准卡第一步：服务端签发挑战（绑定 intent/载荷/对象/连接器目标）。 */
  const openApprovalCard = (proposal?: ProposalRow) => {
    void (async () => {
      setError('')
      setOkMsg('')
      setBusy('prepare')
      try {
        // 提案执行用提案绑定载荷（意图指纹以提案为准）；表单立新提案用表单载荷
        const payload = proposal ? proposal.payload : parsePayloadOf(payloadText, t)
        const out = unwrap<{
          challengeId: string
          contextDigest: string
          expiresAt: string
          approvalCard: {
            behaviorId: string
            objectRef: string
            payload: Record<string, unknown>
            operationId?: string
            connector: { id: string; env: string; kind?: string }
          }
        }>(
          await api.prepareAction({
            name: PKG_NAME,
            version: PKG_VERSION,
            behaviorId: proposal ? proposal.behaviorId : behaviorId,
            objectRef: proposal ? proposal.objectRef : objectRef,
            payload,
            ...(proposal ? { proposalId: proposal.proposalId } : {}),
          }),
        )
        setPrep({
          challengeId: out.challengeId,
          contextDigest: out.contextDigest,
          expiresAt: out.expiresAt,
          ...(proposal ? { proposalId: proposal.proposalId } : {}),
          ...(proposal ? { decisionId: proposal.decisionId, candidateId: proposal.candidateId } : { decisionId, candidateId }),
          behaviorId: out.approvalCard.behaviorId,
          objectRef: out.approvalCard.objectRef,
          payload: out.approvalCard.payload,
          ...(out.approvalCard.operationId !== undefined ? { operationId: out.approvalCard.operationId } : {}),
          connector: out.approvalCard.connector,
        })
        // 批准卡前置在表单上方：打开后自动带入视野（人工核对后确认）
        setTimeout(() => {
          try {
            document.querySelector('[data-e2e="approval-card"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
          } catch { /* ignore scroll errors */ }
        }, 80)
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  /** 批准卡第二步：人工确认后携挑战消费执行（单次、TTL、摘要绑定 fail-closed）。 */
  const confirmExecute = () => {
    if (!prep) return
    void (async () => {
      setError('')
      setOkMsg('')
      setBusy('execute')
      try {
        const out = unwrap<{
          actionId: string
          status: string
          replayed: boolean
          externalRef?: string
          note?: string
          connectorKind: string
          simulated: boolean
        }>(
          await api.executeAction({
            name: PKG_NAME,
            version: PKG_VERSION,
            behaviorId: prep.behaviorId,
            objectRef: prep.objectRef,
            payload: prep.payload,
            ...(prep.proposalId !== undefined ? { proposalId: prep.proposalId } : {}),
            approval: { challengeId: prep.challengeId, contextDigest: prep.contextDigest },
          }),
        )
        // 结果如实呈现：按 status 分色调（succeeded=绿；compensated/unknown/dispatched=警示；failed=红），note 不丢
        setOkTone(statusToneOf(out.status))
        setOkMsg(
          `${t('executed')}: ${out.actionId} · ${out.status}${out.replayed ? ` ${t('replayed')}` : ''}`
            + ` · ${out.externalRef ?? '—'} · ${out.connectorKind}${out.simulated ? ` (${t('simulated')})` : ''}`
            + (out.note !== undefined && out.note !== '' ? ` · ${out.note}` : ''),
        )
        // 表单直达执行同为「提交消费草稿」（提案执行不误删另存的草稿）
        if (prep.proposalId === undefined) localStorage.removeItem(`${NS}.action-draft`)
        setPrep(null)
        loadChain(runId)
      } catch (e) {
        // P0-1 拒绝码上墙（双语）：PROPOSAL_REQUIRED 如实呈现；其余拒绝回退原文（不吞原因）
        const emsg = e instanceof Error ? e.message : String(e)
        setError(emsg.includes('PROPOSAL_REQUIRED') ? t('errProposalRequired') : errText(e))
        // 被拒不刷新链会残留已消费提案的「批准执行」入口：拒绝后重拉治理链（保留拒绝错误卡）
        loadChain(runId, { keepError: true })
      } finally {
        setBusy('')
      }
    })()
  }

  const reconcile = (actionId: string) => {
    void (async () => {
      setError('')
      setOkMsg('')
      setBusy('reconcile')
      try {
        const out = unwrap<{ actionId: string; status: string; externalRef?: string; note?: string }>(
          await api.reconcileAction({ actionId }),
        )
        setOkTone(statusToneOf(out.status))
        setOkMsg(`${t('reconcileDone')}: ${out.actionId} → ${out.status} · ${out.externalRef ?? '—'} · ${out.note ?? ''}`)
        loadChain(runId)
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  const runQ = runFilter.trim().toLowerCase()
  const visibleRuns = runQ === ''
    ? runs
    : runs.filter((r) =>
        r.runId.toLowerCase().includes(runQ)
        || r.scenarioId.toLowerCase().includes(runQ)
        || `${r.package?.name ?? ''}@${r.package?.version ?? ''}`.toLowerCase().includes(runQ))
  const runOptionText = (r: RunRow): string => {
    const scen = r.scenarioId.length > 16 ? `${r.scenarioId.slice(0, 15)}…` : r.scenarioId
    return `${r.runId} · ${scen} · ${fmtLocalShort(r.savedAt)}`
  }
  const { decisions, actions, pendingProposals, uiBehavior, uiLayout, hasDraftButton, knownRefs } =
    actionFormMetaOf(chain, behaviorId, objectRef)
  const objectOptions = [...new Set(
    [objectRef, ...knownRefs, ...runCands.map((c) => refOf(c.objectRef))].filter((s) => s !== ''),
  )]
  const onCandidateChange = (id: string): void => {
    setCandidateId(id)
    const c = runCands.find((x) => x.candidateId === id)
    if (c !== undefined) setObjectRef(refOf(c.objectRef))
  }

  return h(
    'div',
    { className: 'txri-gov' },
    h('span', { className: 'txri-sr' }, 'humanReviewRequired=true'),
    h('h3', null, t('actionTitle')),
    h('p', { className: 'txri-sub' }, t('actionSubtitle')),
    prep === null && error ? h('p', { className: 'txri-err' }, `${t('error')}: ${error}`) : null,
    okMsg ? h('p', { className: okTone === 'ok' ? 'txri-ok' : okTone === 'warn' ? 'txri-warnbox' : 'txri-err' }, okMsg) : null,
    h(
      'div',
      { className: 'txri-bar' },
      h('label', null, `${t('runId')}: `),
      h('input', {
        type: 'search',
        'data-e2e': 'action-run-filter',
        placeholder: t('actionRunFilterPh'),
        'aria-label': t('actionRunFilterPh'),
        value: runFilter,
        disabled: busy !== '',
        style: { minWidth: '180px' },
        onChange: (e: { target: { value: string } }) => setRunFilter(e.target.value),
      }),
      h(
        'select',
        { value: runId, disabled: busy !== '', onChange: (e: { target: { value: string } }) => setRunId(e.target.value) },
        ...visibleRuns.map((r) => h('option', { key: r.runId, value: r.runId, title: r.runId }, runOptionText(r))),
      ),
    ),
    h('p', { className: 'txri-note' }, t('actionRunHint')),
    ...ActionCardView({ t, prep, busy, confirmExecute, setPrep, ...(error ? { error } : {}), ...(onGoReview ? { onReReview: onGoReview } : {}) }),
    prep === null
      ? h('div', { className: 'txri-card txri-form-card' },
          ...ActionFormView({
            t, decisions, decisionId, setDecisionId, candidateId, onCandidateChange, busy, behaviorId, setBehaviorId,
            objectRef, setObjectRef, objectOptions, payloadText, setPayloadText, hasDraftButton, saveDraft, createProposal,
            fields: ActionFieldsView({
              t, uiBehavior, uiLayout, payloadText, knownRefs: objectOptions, busy, popupField, setPopupField, setPayloadField,
            }),
          }),
        )
      : null,
    ...ActionProposalsView({ t, pendingProposals, busy, setBehaviorId, setObjectRef, openApprovalCard, ...(prep?.proposalId !== undefined ? { activeProposalId: prep.proposalId } : {}) }),
    ...ActionActionsView({ t, actions, busy, reconcile }),
  )
}

/* ── 对象视图面（issue #30 WP-D）：实体浏览 → 邻域跳转 → 按对象发起动作 ── */

interface BrowseRow {
  id: string
  type: string
  attrs?: Record<string, unknown>
}

/* ── ① 吸收 OMF §8.3：属性控件渲染（UiMapAttr.control 消费 + ⑦ 字典显示名口径） ── */

/** 属性值按控件类型只读渲染：bool=勾选、date=日期选择、enum=字典下拉（code 稳定、显示名 labels 可改）。 */
function attrValueControl(attr: UiMapAttr, value: unknown): ReactNode {
  const common = { disabled: true, 'data-e2e': `attr-${attr.name}` }
  switch (attr.control) {
    case 'CHECKBOX':
      return h('input', { type: 'checkbox', checked: value === true, ...common })
    case 'DATEPICKER':
      return h('input', { type: 'date', value: typeof value === 'string' ? value.slice(0, 10) : '', ...common })
    case 'NUMBER':
      return h('input', { type: 'number', value: value === undefined || value === null ? '' : String(value), ...common })
    case 'COMBO': {
      // 字典纪律（⑦）：code 为稳定存储值、显示名可改——展示 label、title 回显 code 不动存储值；
      // 字典全选项只读列出（values+labels），当前值 selected；字典缺失/外部字典退化显示当前值
      const dict = attr.enumValuesRef !== undefined ? UI_MAP.dicts[attr.enumValuesRef] : undefined
      const code = value === undefined || value === null ? '' : String(value)
      if (dict === undefined) {
        const label = code
        return h(
          'select',
          { value: code, title: code, ...common },
          code === '' ? h('option', { value: '' }, '—') : h('option', { value: code }, label),
        )
      }
      return h(
        'select',
        { value: code, title: code, ...common },
        code === '' ? h('option', { value: '' }, '—') : null,
        ...dict.values.map((v) => h('option', { key: v, value: v }, dict.labels[v] ?? v)),
        // 当前值不在字典 values（外部/退役值）：补 option 保住 selected 回显，不丢值
        code !== '' && !dict.values.includes(code)
          ? h('option', { key: code, value: code }, dict.labels[code] ?? code)
          : null,
      )
    }
    case 'TEXTAREA':
      return h('textarea', { rows: 2, value: value === undefined || value === null ? '' : String(value), ...common })
    case 'POPUP_SELECT':
    case 'TEXTBOX':
    default:
      return h('input', { type: 'text', value: value === undefined || value === null ? '' : String(value), ...common })
  }
}

/** 对象属性面（UiMapAttr.control 逐条消费）：有值属性按控件渲染，无属性不占位。 */
const ATTR_LABEL_KEY: Record<string, string> = {
  binId: 'attrBinId',
  binNo: 'attrBinNo',
  zone: 'attrZone',
  wasteType: 'attrWasteType',
  fillLevel: 'attrFillLevel',
  fillRatio: 'attrFillRatio',
  hazardFlag: 'attrHazardFlag',
  lastEmptiedAt: 'attrLastEmptiedAt',
  routeId: 'attrRouteId',
  routeNo: 'attrRouteNo',
  stopCount: 'attrStopCount',
  plannedMinutes: 'attrPlannedMinutes',
}
function attrLabelOf(t: (k: string) => string, name: string): string {
  const key = ATTR_LABEL_KEY[name]
  if (key !== undefined) return t(key)
  return name.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase())
}
function attrCells(t: (k: string) => string, o: BrowseRow): ReactNode {
  const spec = UI_MAP.objects[o.type]
  const attrs = spec?.attributes ?? []
  const keys = attrs.length > 0 ? attrs.map((a) => a.name) : Object.keys(o.attrs ?? {})
  const present = keys.filter((name) => o.attrs !== undefined && o.attrs[name] !== undefined)
  if (present.length === 0) return null
  return h(
    'div',
    { 'data-e2e': 'uimap-attrs', className: 'txri-attr-grid' },
    ...present.map((name) => {
      const a = attrs.find((x) => x.name === name)
      const raw = o.attrs?.[name]
      let display = raw === null || raw === undefined ? '—' : String(raw)
      if (a?.enumValuesRef !== undefined && typeof raw === 'string') {
        display = UI_MAP.dicts[a.enumValuesRef]?.labels?.[raw] ?? raw
      }
      if (typeof raw === 'boolean') display = raw ? t('boolYes') : t('boolNo')
      // 包内 int 语义布尔（如 hazardFlag 0/1，ISSUED 包不可改类型）按名后缀 Flag 显示 是/否
      const boolish = a?.type === 'bool' || /flag$/i.test(name)
      if (boolish && typeof raw !== 'boolean') {
        display = raw === 1 || raw === '1' || raw === 'true' ? t('boolYes') : t('boolNo')
      }
      if (a?.type === 'date' && typeof raw === 'string' && raw.length >= 10) display = raw.slice(0, 10)
      return h(
        'span',
        { key: name, className: 'txri-attr' },
        h('em', null, attrLabelOf(t, name)),
        h('b', null, display),
      )
    }),
  )
}

interface ExpandView {
  seedId: string
  hops: number
  direction: string
  objects: BrowseRow[]
  relations: Array<{ id: string; type: string; from: string; to: string }>
  seedIds: string[]
  missingSeedIds: string[]
  truncated: boolean
  stats: { seeds: number; objects: number; relations: number; candidates: number }
}

function ObjectPanel(props: {
  t: (k: string) => string
  ctx: Ctx
  onActFromObject: (objectRef: string) => void
  /** 缺口1：回查询预填（复核面「回查询补数」带出类型过滤/缺失提示）。 */
  prefill?: ObjectPrefill | null
}) {
  const { t, ctx, onActFromObject } = props
  const api = ctx.remote['ontoRuntime']
  const [channel, setChannel] = useState<'dataset' | 'source'>(DATA_MODE === 'dataset' ? 'dataset' : 'source')
  const [datasetText, setDatasetText] = useState('')
  const [sourceId, setSourceId] = useState(SOURCE_ID)
  const [sources, setSources] = useState<SourceRow[]>([])
  const [typeFilter, setTypeFilter] = useState('')
  // 缺口1：回查询预填提示（复核面「回查询补数」带出的缺失特征提示）
  const [prefillHint, setPrefillHint] = useState('')
  // 缺口2：特征投影调试（projectFeatures 双入口对称——与 Agent project_features 同源）
  const [projRecipes, setProjRecipes] = useState('')
  const [projOut, setProjOut] = useState<{
    projected: Array<{ candidateId: string; keys: string[] }>
    derived: string[]
    overrides: Array<{ candidateId: string; key: string }>
    stats: { candidates: number; projectedWrites: number; derivedRecipes: number; overriddenFeatures: number }
  } | null>(null)
  const [rows, setRows] = useState<BrowseRow[]>([])
  const [types, setTypes] = useState<Array<{ type: string; count: number }>>([])
  const [total, setTotal] = useState(0)
  const [offset, setOffset] = useState(0)
  const [expanded, setExpanded] = useState<ExpandView | null>(null)
  const [hops, setHops] = useState(1)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  // 认证状态条（P0-3 元素认证上墙）：certificationSummary 单点口径（服务端已按调用方身份裁剪可见面）
  const [cert, setCert] = useState<CertSummary | null>(null)
  const pageSize = 50

  useEffect(() => {
    if (!api) return
    void (async () => {
      try {
        const out = unwrap<{ sources: SourceRow[] }>(
          await api.listSourceConfigs({ name: PKG_NAME, version: PKG_VERSION }),
        )
        const list = [...(out.sources ?? [])]
        if (SOURCE_ID !== '' && !list.some((s) => s.sourceId === SOURCE_ID)) {
          list.unshift({ sourceId: SOURCE_ID })
        }
        setSources(list)
        if (list.length > 0 && !list.some((s) => s.sourceId === sourceId)) {
          setSourceId(list[0].sourceId)
        }
      } catch {
        setSources(SOURCE_ID !== '' ? [{ sourceId: SOURCE_ID }] : [])
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 预填应用（缺口1；nonce 触发，同载荷重复点击也生效）
  useEffect(() => {
    const p = props.prefill
    if (!p) return
    if (p.typeFilter !== undefined && p.typeFilter !== '') setTypeFilter(p.typeFilter)
    setPrefillHint(p.missingHint ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.prefill?.nonce])

  // 认证状态条（元素认证上墙）：guarded 取数——ontoModel 命名空间缺席/旧包无认证面 → 整条静默不渲染，不报错
  useEffect(() => {
    const modelApi = ctx.remote['ontoModel']
    const fn = modelApi?.certificationSummary
    if (typeof fn !== 'function') return
    let alive = true
    void (async () => {
      try {
        const out = unwrap<CertSummary>(await fn({ name: PKG_NAME, version: PKG_VERSION }))
        if (alive) setCert(out)
      } catch {
        if (alive) setCert(null)
      }
    })()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!api) {
    return h('div', { className: 'txri-gov' }, h('p', { className: 'txri-err' }, 'remote.ontoRuntime missing'))
  }

  const channelRequest = (): Record<string, unknown> => {
    if (channel === 'dataset') {
      if (datasetText.trim() === '') throw new Error(t('datasetRequired'))
      try {
        return { dataset: JSON.parse(datasetText) }
      } catch {
        throw new Error(t('datasetInvalid'))
      }
    }
    if (sourceId === '') throw new Error(t('sourceRequired'))
    return { sourceId }
  }

  const browse = (nextOffset: number) => {
    void (async () => {
      setError('')
      setBusy('browse')
      setExpanded(null)
      try {
        const out = unwrap<{ objects: BrowseRow[]; types: Array<{ type: string; count: number }>; total: number }>(
          await api.browseObjects({
            name: PKG_NAME,
            version: PKG_VERSION,
            ...channelRequest(),
            ...(typeFilter !== '' ? { typeFilter } : {}),
            offset: nextOffset,
            limit: pageSize,
          }),
        )
        setRows(out.objects ?? [])
        setTypes(out.types ?? [])
        setTotal(out.total ?? 0)
        setOffset(nextOffset)
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  const expand = (seed: BrowseRow) => {
    void (async () => {
      setError('')
      setBusy('expand')
      try {
        const out = unwrap<{
          dataset: { objects: BrowseRow[]; relations: Array<{ id: string; type: string; from: string; to: string }> }
          seedIds: string[]
          missingSeedIds: string[]
          truncated: boolean
          stats: { seeds: number; objects: number; relations: number; candidates: number }
        }>(
          await api.expandEntity({
            name: PKG_NAME,
            version: PKG_VERSION,
            ...channelRequest(),
            seedIds: [seed.id],
            hops,
            direction: 'both',
          }),
        )
        // missingSeedIds / truncated 显式呈现（不静默吞）
        setExpanded({
          seedId: seed.id,
          hops,
          direction: 'both',
          objects: out.dataset?.objects ?? [],
          relations: out.dataset?.relations ?? [],
          seedIds: out.seedIds ?? [],
          missingSeedIds: out.missingSeedIds ?? [],
          truncated: out.truncated === true,
          stats: out.stats ?? { seeds: 0, objects: 0, relations: 0, candidates: 0 },
        })
        setTimeout(() => {
          try {
            document.querySelector('[data-e2e="expand-view"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
          } catch { /* ignore scroll errors */ }
        }, 80)
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  const expandView = (): ReactNode[] => {
    if (!expanded) return []
    return [
      h(
        'div',
        { key: 'ex', className: 'txri-card', 'data-e2e': 'expand-view', style: { scrollMarginTop: '64px' } },
        h('h4', null, t('neighborhoodTitle').replace('{seed}', expanded.seedId).replace('{hops}', String(expanded.hops))),
        h(
          'div',
          { key: 'st', className: 'txri-bar' },
          h('span', { className: 'txri-note' },
            `${t('objects')}: ${expanded.stats.objects} · ${t('relations')}: ${expanded.stats.relations} · ${t('candidates')}: ${expanded.stats.candidates}`),
          expanded.truncated ? h(Tag, { text: t('truncatedBadge'), tone: 'warn' }) : null,
          expanded.missingSeedIds.length > 0
            ? h(Tag, { text: `${t('missingSeeds')}: ${expanded.missingSeedIds.join(',')}`, tone: 'err' })
            : null,
        ),
        h('h5', null, t('objects')),
        h(
          'ul',
          { key: 'ol' },
          ...expanded.objects.map((o) =>
            h(
              'li',
              { key: `${o.type}:${o.id}` },
              h('b', { style: { fontWeight: 650 } }, objectDisplayOf(`${o.type}:${o.id}`)),
              ' ',
              h('span', { className: 'txri-note txri-mono', title: `${o.type}:${o.id}` }, `${o.type}:${o.id}`),
              ' ',
              h(Button,
                {
                  type: 'button',
                  disabled: !!busy,
                  onClick: () => onActFromObject(`${o.type}:${o.id}`),
                },
                t('actOnObject'),
              ),
              attrCells(t, o),
            ),
          ),
        ),
        h('h5', null, t('relations')),
        expanded.relations.length === 0
          ? h('p', { className: 'txri-note' }, t('relationsEmpty'))
          : h(
              'table',
              { key: 'rl' },
              h(
                'thead',
                null,
                h('tr', null, h('th', null, t('relIdCol')), h('th', null, t('relTypeCol')), h('th', null, t('relFromCol')), h('th', null, t('relToCol'))),
              ),
              h(
                'tbody',
                null,
                ...expanded.relations.map((r) =>
                  h(
                    'tr',
                    { key: r.id },
                    h('td', { className: 'txri-mono' }, r.id),
                    h('td', null, relationDisplayOf(t, r.type)),
                    h('td', { className: 'txri-mono' }, r.from),
                    h('td', { className: 'txri-mono' }, r.to),
                  ),
                ),
              ),
            ),
      ),
    ]
  }

  const project = () => {
    void (async () => {
      setError('')
      setBusy('project')
      try {
        const recipes = projRecipes.trim() === '' ? undefined : JSON.parse(projRecipes)
        const out = unwrap<{
          projected: Array<{ candidateId: string; keys: string[] }>
          derived: string[]
          overrides: Array<{ candidateId: string; key: string }>
          stats: { candidates: number; projectedWrites: number; derivedRecipes: number; overriddenFeatures: number }
        }>(
          await api.projectFeatures({
            name: PKG_NAME,
            version: PKG_VERSION,
            ...channelRequest(),
            ...(recipes !== undefined ? { recipes } : {}),
          }),
        )
        setProjOut({
          projected: out.projected ?? [],
          derived: out.derived ?? [],
          overrides: out.overrides ?? [],
          stats: out.stats,
        })
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  // 投影调试视图（缺口2）：计数 + 投影键 + 派生配方名 + 事实覆盖（不回显 attrs/特征值正文）
  const projectView = (): ReactNode[] => {
    if (!projOut) return []
    return [
      h(
        'div',
        { key: 'pj', className: 'txri-card', 'data-e2e': 'project-out' },
        h('h4', null, t('projectTitle')),
        h(
          'p',
          { className: 'txri-note' },
          `${t('projectStats')}：${t('projCandidates')} ${projOut.stats.candidates} · ${t('projWrites')} ${projOut.stats.projectedWrites}`
            + ` · ${t('projDerived')} ${projOut.stats.derivedRecipes} · ${t('projOverrides')} ${projOut.stats.overriddenFeatures}`,
        ),
        // 口径注（R46 A01）：投影统计=数据集候选（含运行时可能排除项），与运行页「候选数」口径不同
        h('p', { className: 'txri-note', 'data-e2e': 'proj-scope-note' }, t('projScopeNote')),
        h('h5', null, t('projectedKeys')),
        projOut.projected.length
          ? h(
              'ul',
              null,
              ...projOut.projected.map((p) =>
                h('li', { key: p.candidateId }, h('span', { className: 'txri-mono' }, `${p.candidateId}: ${p.keys.join(', ') || '—'}`)),
              ),
            )
          : h('p', { className: 'txri-note' }, t('projectNone')),
        h('h5', null, t('derivedRecipes')),
        projOut.derived.length
          ? h('p', { className: 'txri-mono' }, projOut.derived.join(', '))
          : h('p', { className: 'txri-note' }, t('projectNone')),
        h('h5', null, t('featureOverrides')),
        projOut.overrides.length
          ? h(
              'ul',
              null,
              ...projOut.overrides.map((o, i) =>
                h('li', { key: i }, h('span', { className: 'txri-mono' }, `${o.candidateId}.${o.key}`)),
              ),
            )
          : h('p', { className: 'txri-note' }, t('projectNone')),
      ),
    ]
  }

  // 认证状态条（对象/模型展示面板头部）：rollup 徽章 + 可见元素逐条三态（stale 带原认证人）
  const certView = (): ReactNode => {
    if (!cert) return null
    const rollupKey = cert.status === 'certified' ? 'certCertified' : cert.status === 'partial' ? 'certPartial' : 'certPending'
    const rollupTone = cert.status === 'certified' ? 'ok' : cert.status === 'partial' ? 'warn' : undefined
    return h(
      'div',
      { key: 'cert', 'data-e2e': 'cert-bar', className: 'txri-bar' },
      h('span', { className: 'txri-note' }, `${t('certTitle')}:`),
      h(Tag, { text: `${t(rollupKey)} ${cert.certified}/${cert.total}`, tone: rollupTone }),
      ...cert.elements.map((el) =>
        el.status === 'certified'
          ? h(Tag, { key: el.id, text: `✓ ${el.id} · ${t('certBy')} ${el.by ?? '—'}`, tone: 'ok' })
          : el.status === 'stale'
            ? h(Tag, { key: el.id, text: `${el.id} · ${t('certStale')}·${el.by ?? '—'}`, tone: 'warn' })
            : h(Tag, { key: el.id, text: `${el.id} · ${t('certPending')}` }),
      ),
    )
  }

  return h(
    'div',
    { className: 'txri-gov' },
    h('span', { className: 'txri-sr' }, 'humanReviewRequired=true'),
    h('h3', null, t('objectsTitle')),
    h('p', { className: 'txri-sub' }, t('objectsSubtitle')),
    certView(),
    error ? h('p', { className: 'txri-err' }, `${t('error')}: ${error}`) : null,
    // 缺口1：回查询预填提示（复核面「回查询补数」带出的缺失特征提示）
    prefillHint !== '' ? h('p', { key: 'pht', className: 'txri-note' }, prefillHint) : null,
    h(
      'div',
      { className: 'txri-bar txri-controlbar' },
      h('span', { className: 'txri-note' }, `${t('channel')}:`),
      h(Button,
        {
          type: 'button',
          className: channel === 'dataset' ? 'txri-segbtn on' : 'txri-segbtn',
          disabled: busy !== '',
          onClick: () => setChannel('dataset'),
        },
        t('channelExplore'),
      ),
      h(Button,
        {
          type: 'button',
          className: channel === 'source' ? 'txri-segbtn on' : 'txri-segbtn',
          disabled: busy !== '',
          onClick: () => setChannel('source'),
        },
        t('channelFormal'),
      ),
      channel === 'source' && sources.length > 0
        ? h(
            'select',
            {
              value: sourceId,
              disabled: busy !== '',
              onChange: (e: { target: { value: string } }) => setSourceId(e.target.value),
            },
            ...sources.map((s) =>
              h('option', { key: s.sourceId, value: s.sourceId }, s.sourceKind ? `${s.sourceId} · ${s.sourceKind}` : s.sourceId),
            ),
          )
        : null,
      h('label', null, `${t('entityType')}: `),
      h(
        'select',
        {
          value: typeFilter,
          disabled: busy !== '',
          onChange: (e: { target: { value: string } }) => setTypeFilter(e.target.value),
        },
        h('option', { value: '' }, t('entityAll')),
        // 预填的 typeFilter 未在已加载 types 里时补一个保底 option，让下拉即时回显（不显示成 '—'）
        typeFilter !== '' && !types.some((x) => x.type === typeFilter)
          ? h('option', { key: typeFilter, value: typeFilter }, typeFilter)
          : null,
        ...types.map((x) => h('option', { key: x.type, value: x.type }, `${UI_MAP.objects[x.type]?.name ?? x.type}（${x.type}）· ${x.count}`)),
      ),
      h('label', null, `${t('hops')}: `),
      h(
        'select',
        { value: String(hops), disabled: busy !== '', onChange: (e: { target: { value: string } }) => setHops(Number(e.target.value) || 1) },
        h('option', { value: '0' }, '0'),
        h('option', { value: '1' }, '1'),
        h('option', { value: '2' }, '2'),
        h('option', { value: '3' }, '3'),
      ),
      h(Button,
        { type: 'button', className: 'txri-primary', disabled: !!busy, onClick: () => browse(0) },
        t('browse'),
      ),
    ),
    channel === 'dataset'
      ? h('textarea', {
          className: 'txri-mono',
          rows: 5,
          style: { width: '100%', boxSizing: 'border-box' as const },
          value: datasetText,
          disabled: busy !== '',
          placeholder: '{ "objects": [], "relations": [], "candidates": [] }',
          onChange: (e: { target: { value: string } }) => setDatasetText(e.target.value),
        })
      : null,
    h(
      'div',
      { className: 'txri-bar' },
      h('span', { className: 'txri-note' }, `${t('objects')}: ${total}`),
      h(Button,
        { type: 'button', disabled: !!busy || offset === 0, onClick: () => browse(Math.max(0, offset - pageSize)) },
        t('pagePrev'),
      ),
      h('span', { className: 'txri-note' }, total === 0 ? '—' : `${offset + 1}–${Math.min(offset + pageSize, total)}`),
      h(Button,
        { type: 'button', disabled: !!busy || offset + pageSize >= total, onClick: () => browse(offset + pageSize) },
        t('pageNext'),
      ),
    ),
    rows.length > 0
      ? h(
          'table',
          null,
          h(
            'thead',
            null,
            h('tr', null, h('th', null, t('objectRef')), h('th', null, t('attrCol')), h('th', null, t('colActions'))),
          ),
          h(
            'tbody',
            null,
            ...rows.map((o) =>
              h(
                'tr',
                { key: `${o.type}:${o.id}` },
                h(
                  'td',
                  null,
                  h('div', { style: { fontWeight: 650 }, title: `${o.type}:${o.id}` }, objectDisplayOf(`${o.type}:${o.id}`)),
                ),
                h(
                  'td',
                  null,
                  h('div', UI_MAP.objects[o.type]?.name ?? o.type),
                  attrCells(t, o),
                ),
                h(
                  'td',
                  null,
                  h(Button,
                    {
                      type: 'button',
                      disabled: !!busy,
                      'aria-expanded': expanded?.seedId === o.id,
                      onClick: () => {
                        if (expanded?.seedId === o.id) setExpanded(null)
                        else expand(o)
                      },
                    },
                    expanded?.seedId === o.id ? t('collapse') : t('expand'),
                  ),
                  ' ',
                  h(Button,
                    {
                      type: 'button',
                      disabled: !!busy,
                      onClick: () => onActFromObject(`${o.type}:${o.id}`),
                    },
                    t('actOnObject'),
                  ),
                ),
              ),
            ),
          ),
        )
      : h(EmptyState, { text: t('objectsEmptyHint') }),
    ...expandView(),
    // 缺口2：特征投影调试入口（与 Agent project_features 同源；recipes 可选）——收进专家折叠区
    h(
      'details',
      { key: 'pjadv', className: 'txri-json-adv', 'data-e2e': 'project-adv' },
      h('summary', null, t('projectAdvTitle')),
      h(
        'div',
        { key: 'pjbar', className: 'txri-bar', style: { marginTop: '8px' } },
        h(Button,
          { type: 'button', className: 'txri-secondary', disabled: !!busy, 'data-e2e': 'project-features', onClick: project },
          busy === 'project' ? t('running') : t('projectBtn'),
        ),
        h('input', {
          type: 'text',
          'data-e2e': 'project-recipes',
          placeholder: t('projectRecipes'),
          value: projRecipes,
          disabled: busy !== '',
          style: { minWidth: '240px' },
          onChange: (e: { target: { value: string } }) => setProjRecipes(e.target.value),
        }),
      ),
      ...projectView(),
    ),
  )
}

export function createPlugin(React: typeof import('react')): PluginModule {
  setReact(React)

  return {
    inject: ['slots', 'locale', 'remote', 'remote.ontoRuntime', 'layout'],
    apply(ctx: Ctx) {
      const t = ctx.locale.bind(NS)
      installT(t)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), '__PLUGIN_INSERT_ID__: dictionaries')

      ctx.effect(() => {
        const style = document.createElement('style')
        style.textContent = CSS
        document.head.appendChild(style)
        return () => style.remove()
      }, '__PLUGIN_INSERT_ID__: styles')

      function PanelIcon({ size }: { size?: number }) {
        const px = size || 20
        return h(
          'svg',
          { viewBox: '0 0 24 24', width: px, height: px, 'aria-hidden': true, style: { display: 'block' } },
          h('rect', { x: 4, y: 4, width: 16, height: 16, rx: 3, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8 }),
          h('path', { d: 'M8 16V10M12 16v-3M16 16V8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
        )
      }

      function Panel() {
        const [tab, setTab] = useState<'run' | 'review' | 'action' | 'objects' | 'pages'>('run')
        const [flowDone, setFlowDone] = useState<{ run: boolean; review: boolean }>({ run: false, review: false })
        // 页签完成勾由持久数据推导（跨刷新/重进不丢失）：有运行 → ✓运行；有复核决定 → ✓复核
        useEffect(() => {
          const api = ctx.remote['ontoRuntime']
          if (!api) return
          void (async () => {
            try {
              const runsOut = unwrap<{ runs: Array<{ runId: string }> }>(await api.listRuns())
              const hasRun = (runsOut.runs ?? []).length > 0
              let hasDecision = false
              if (hasRun) {
                const q = unwrap<{ runs: RunRow[] }>(await api.listReviewQueue())
                hasDecision = (q.runs ?? []).some((r) => r.latestDecision !== undefined)
              }
              setFlowDone((d) => {
                const next = { run: d.run || hasRun, review: d.review || hasDecision }
                return next.run === d.run && next.review === d.review ? d : next
              })
            } catch { /* 推导失败不阻断页签 */ }
          })()
        }, [])
        const [actionPrefill, setActionPrefill] = useState('')
        // 缺口1：pendingChecks 补数回路——复核面一键带出到运行/对象 tab（nonce 防同载荷失效）
        const [runPrefill, setRunPrefill] = useState<RunPrefill | null>(null)
        const [objectPrefill, setObjectPrefill] = useState<ObjectPrefill | null>(null)
        const tabs: Array<['run' | 'review' | 'action' | 'objects' | 'pages', string]> = [
          ['run', t('tabRun')],
          ['review', t('tabReview')],
          ['action', t('tabAction')],
          ['objects', t('tabObjects')],
          ['pages', t('tabPages')],
        ]
        // 导航收口（R15 P1-1）：页签为唯一流程导航；主流程已完成步骤以 ✓ 前缀呈现进度，
        // aria-label 保持纯标签（可访问名与 E2E 精确匹配不因 ✓ 破坏）。
        const flowOrder: Array<'run' | 'review' | 'action'> = ['run', 'review', 'action']
        const flowIndex = flowOrder.indexOf(tab as 'run' | 'review' | 'action')
        return h(
          'div',
          { className: 'txri-shell' },
          h('span', { className: 'txri-sr' }, 'humanReviewRequired=true'),
          h(
            'header',
            { className: 'txri-hero' },
            h(
              'div',
              { className: 'txri-hero-main' },
              h(
                'div',
                { className: 'txri-mark', 'aria-hidden': true },
                h(
                  'svg',
                  { viewBox: '0 0 24 24', width: 22, height: 22, fill: 'none' },
                  h('circle', { cx: 6, cy: 12, r: 2.2, fill: 'currentColor' }),
                  h('circle', { cx: 18, cy: 6, r: 2.2, fill: 'currentColor' }),
                  h('circle', { cx: 18, cy: 18, r: 2.2, fill: 'currentColor' }),
                  h('path', { d: 'M8 11l8-4M8 13l8 4', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
                ),
              ),
              h(
                'div',
                { className: 'txri-hero-text' },
                h('div', { className: 'txri-eyebrow' }, t('heroEyebrow')),
                h('h1', { className: 'txri-hero-title' }, t('title')),
                h('p', { className: 'txri-hero-sub' }, t('subtitle')),
              ),
            ),
            h(
              'div',
              { className: 'txri-hero-chips' },
              h('span', { className: 'txri-chip' }, t('heroChipReview')),
              h('span', { className: 'txri-chip txri-chip-muted' }, `${PKG_NAME}@${PKG_VERSION}`),
            ),
          ),
          h(
            'div',
            { className: 'txri-bar txri-tabbar' },
            ...tabs.map(([key, label]) => {
              const ki = flowOrder.indexOf(key as 'run' | 'review' | 'action')
              const done = (key === 'run' && flowDone.run)
                || (key === 'review' && flowDone.review)
                || (ki >= 0 && flowIndex >= 0 && ki < flowIndex)
              return h(Button,
                {
                  key,
                  type: 'button',
                  'aria-label': label,
                  title: done ? t('tabDone') : label,
                  className: tab === key ? 'txri-primary' : '',
                  onClick: () => setTab(key),
                },
                done ? `✓ ${label}` : label,
              )
            }),
          ),
          tab === 'run' ? h(RunPanel, { t, ctx, prefill: runPrefill, onRan: () => setFlowDone((d) => (d.run ? d : { ...d, run: true })) }) : null,
          tab === 'review'
            ? h(ReviewPanel, {
                t,
                ctx,
                onRefill: (p) => {
                  setRunPrefill({ ...p, nonce: Date.now() })
                  setTab('run')
                },
                onQuery: (p) => {
                  setObjectPrefill({ ...p, nonce: Date.now() })
                  setTab('objects')
                },
                onDecided: () => setFlowDone((d) => (d.review ? d : { ...d, review: true })),
              })
            : null,
          tab === 'action' ? h(ActionPanel, { t, ctx, prefill: actionPrefill, onGoReview: () => setTab('review') }) : null,
          tab === 'objects'
            ? h(ObjectPanel, {
                t,
                ctx,
                prefill: objectPrefill,
                onActFromObject: (objectRef: string) => {
                  setActionPrefill(objectRef)
                  setTab('action')
                },
              })
            : null,
          tab === 'pages' ? h(ReportPages, { t, ctx, onGoRun: () => setTab('run') }) : null,
        )
      }

      // 对话内交互报表（chat-run-report S2.5）：tool.call.toolview keyed = show_run_report
      const navigate = (): void => {
        try {
          ctx.layout?.selectPanel(PANEL_ID)
        } catch {
          /* 面板未注册时跳转静默降级（回退文本仍在） */
        }
      }
      const ReportToolView = createReportToolView({
        api: { getRunReport: (request: { runId: string }) => api().getRunReport(request) },
        t,
        navigate,
      })
      const DiffToolView = createDiffToolView({
        api: {
          compareRuns: (request: { runIdA: string; runIdB: string }) => api().compareRuns(request),
        },
        t,
      })
      function api() {
        const remote = ctx.remote['ontoRuntime']
        if (!remote) throw new Error('remote.ontoRuntime missing')
        return remote
      }

      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, Panel),
      )
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 3, locale: NS, label: () => t('panel') },
          PanelIcon,
        ),
      )
      ctx.slots.inject('tool.call.toolview', () =>
        ctx.slots.register(
          { name: 'tool.call.toolview', key: 'show_run_report', locale: NS },
          ReportToolView,
        ),
      )
      ctx.slots.inject('tool.call.toolview', () =>
        ctx.slots.register(
          { name: 'tool.call.toolview', key: 'show_run_diff', locale: NS },
          DiffToolView,
        ),
      )
    },
  }
}
