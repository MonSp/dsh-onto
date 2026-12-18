import { h, useState, useEffect, setReact } from './react'
import type { ReactNode, Ctx, PluginModule } from './types'
import { zh, en } from './locale'
import { Button, Tag, Table, Select, Card, EmptyState, ErrorBanner, Loading } from './ui'
import { installT } from './ui/i18n'
import { CSS } from './styles'

const NS = 'dsh-tax.run'
const PANEL_ID = 'dsh-tax-run'
const PKG_NAME = 'tax-risk'
const PKG_VERSION = '1.0.0'
const DEFAULT_SCENARIO = 'SCN-TAX-BURDEN-ANOMALY'
const SOURCE_ID = 'SRC-TAX-CORE'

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

interface ScenarioRow {
  id: string
  name: string
  goal: string
}

interface EvidenceEntry {
  ruleId: string
  score: number
  evidence: string
}

interface PendingCheck {
  ruleId?: string
  note: string
}

interface CandidateRow {
  candidateId: string
  objectRef: string
  riskScore: number
  hitRuleIds: string[]
  evidenceChains: EvidenceEntry[]
  pendingChecks: PendingCheck[]
  pendingVerification?: boolean
}

interface RunResult {
  runId: string
  scenarioId: string
  candidates: CandidateRow[]
  humanReviewRequired: true
  dataStatus?: string
  contractStatus?: string
  audit?: { passed: boolean }
}

function statusTone(s: string | undefined): 'ok' | 'warn' | 'err' | undefined {
  if (s === 'verified' || s === 'conformant') return 'ok'
  if (s === 'conditional' || s === 'pending') return 'warn'
  if (s === 'insufficient' || s === 'unverified' || s === 'non-conformant') return 'err'
  return undefined
}

function RunPanel(props: { t: (k: string) => string; ctx: Ctx }) {
  const { t, ctx } = props
  const api = ctx.remote['ontoRuntime']
  const [scenarios, setScenarios] = useState<ScenarioRow[]>([])
  const [scenarioId, setScenarioId] = useState(DEFAULT_SCENARIO)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [result, setResult] = useState<RunResult | null>(null)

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!api) {
    return h('div', { className: 'ow-wrap' }, h(ErrorBanner, { text: 'remote.ontoRuntime missing' }))
  }

  const run = () => {
    void (async () => {
      setError('')
      setBusy('run')
      setResult(null)
      try {
        const out = unwrap<{ result: RunResult }>(
          await api.runScenario({
            name: PKG_NAME,
            version: PKG_VERSION,
            scenarioId,
            sourceId: SOURCE_ID,
            analysisMode: 'explore',
          }),
        )
        setResult(out.result)
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  const cands = result?.candidates ?? []

  const resultView = (): ReactNode[] => {
    if (!result) return [h(EmptyState, { key: 'e', text: t('empty') })]
    return [
      h(
        'p',
        { key: 'rid', className: 'ow-note ow-mono' },
        `${t('runId')}: ${result.runId}`,
      ),
      h(
        'div',
        { key: 'meta', className: 'ow-row' },
        result.dataStatus !== undefined
          ? h(Tag, { key: 'ds', text: `${t('dataStatus')}: ${result.dataStatus}`, tone: statusTone(result.dataStatus) })
          : null,
        result.contractStatus !== undefined
          ? h(Tag, { key: 'cs', text: `${t('contractStatus')}: ${result.contractStatus}`, tone: statusTone(result.contractStatus) })
          : null,
        result.audit !== undefined
          ? h(Tag, { key: 'au', text: `${t('audit')}: ${result.audit.passed ? 'PASS' : 'FAIL'}`, tone: result.audit.passed ? 'ok' : 'err' })
          : null,
        h(Tag, { key: 'hr', text: t('humanReview'), tone: 'ok' }),
      ),
      cands.length === 0
        ? h('p', { key: 'nc', className: 'ow-note' }, t('noCandidates'))
        : h(Table, {
            key: 'ct',
            columns: [
              { key: 'candidateId', label: 'candidateId', className: 'ow-mono', renderer: (_, i) => cands[i].candidateId },
              { key: 'objectRef', label: t('objectRef'), className: 'ow-mono', renderer: (_, i) => cands[i].objectRef },
              { key: 'riskScore', label: t('riskScore'), renderer: (_, i) => String(cands[i].riskScore) },
              {
                key: 'hitRules',
                label: t('hitRules'),
                className: 'ow-mono',
                renderer: (_, i) => (cands[i].hitRuleIds ?? []).join(', ') || '—',
              },
            ],
            rows: cands.map((c) => ({ ...c })),
            rowKey: (_, i) => cands[i].candidateId,
          }),
      ...cands.slice(0, 3).map((c, i) =>
        h(
          Card,
          { key: `d${i}`, title: `${c.candidateId} · ${t('evidence')}` },
          (c.evidenceChains ?? []).length === 0
            ? h('p', { key: 'ee', className: 'ow-note' }, t('evidenceEmpty'))
            : h(
                'ul',
                { key: 'el' },
                ...(c.evidenceChains ?? []).map((e, j) =>
                  h('li', { key: j, className: 'ow-mono' }, `${e.ruleId}: ${e.evidence} (${e.score})`),
                ),
              ),
          h('h4', { key: 'ph', className: 'ow-h2' }, t('pendingChecks')),
          (c.pendingChecks ?? []).length === 0
            ? h('p', { key: 'pe', className: 'ow-note' }, t('pendingEmpty'))
            : h(
                'ul',
                { key: 'pl' },
                ...(c.pendingChecks ?? []).map((p, j) => h('li', { key: j }, p.note)),
              ),
        ),
      ),
    ]
  }

  return h(
    'div',
    { className: 'ow-wrap' },
    h('h3', { className: 'ow-h2' }, t('title')),
    h('div', { className: 'ow-note' }, t('subtitle')),
    h(ErrorBanner, { text: error ? `${t('error')}: ${error}` : '' }),
    h(
      'div',
      { className: 'ow-row' },
      h('label', { className: 'ow-label' }, `${t('scenario')}: `),
      h(
        Select,
        {
          value: scenarioId,
          disabled: busy !== '',
          onChange: (e: { target: { value: string } }) => setScenarioId(e.target.value),
        },
        ...scenarios.map((s) => h('option', { key: s.id, value: s.id }, `${s.id} — ${s.name}`)),
      ),
      h('span', { className: 'ow-note' }, `${t('sourceId')}: ${SOURCE_ID}`),
      h(
        Button,
        { type: 'button', kind: 'primary', disabled: !!busy || !scenarioId, onClick: () => run() },
        busy === 'run' ? h(Loading, { text: t('running') }) : t('run'),
      ),
    ),
    h('div', { className: 'ow-card' }, ...resultView()),
  )
}

export function createPlugin(React: typeof import('react')): PluginModule {
  setReact(React)

  return {
    inject: ['slots', 'locale', 'remote', 'remote.ontoRuntime'],
    apply(ctx: Ctx) {
      const t = ctx.locale.bind(NS)
      installT(t)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-tax: dictionaries')

      ctx.effect(() => {
        const style = document.createElement('style')
        style.textContent = CSS
        document.head.appendChild(style)
        return () => style.remove()
      }, 'dsh-tax: styles')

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
        return h(RunPanel, { t: ctx.locale.bind(NS), ctx })
      }

      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, Panel),
      )
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 3, locale: NS, label: () => ctx.locale.bind(NS)('panel') },
          PanelIcon,
        ),
      )
    },
  }
}
