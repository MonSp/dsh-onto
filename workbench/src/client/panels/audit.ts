import { h, useState } from '../react'
import type { Ctx } from '../types'
import { Tag, Row, Card, ErrorBanner, OkBanner, Loading, IdCell, Button, Stat, Input, Table } from '../ui'
import { unwrap, errText, fmt } from '../helpers'

/* ═══════════════════════════════════════════════════════════════
 * 审计复核（raas 信号②复核面）：导入外部审计包 → 对账/验签检查行 → 人审面
 * 独立性三条件由 wire 层保证：纯读包、检查行可复现、信任根带外（不传显式未执行）
 * ═══════════════════════════════════════════════════════════════ */

type VerifyRow = { name: string; ok: boolean; detail: string }
type FileRow = {
  name: string
  role: 'member' | 'manifest' | 'signature' | 'unlisted'
  present: boolean
  sha256?: string
  listedSha256?: string
  ok: boolean
}
type ReviewView = {
  runId: string
  signed: boolean
  files: FileRow[]
  checks: VerifyRow[]
  reviewOk: boolean
  signatureChecks: VerifyRow[]
  signatureOk: boolean | null
  manifest: {
    package?: { name: string; version: string }
    scenarioId?: string
    exportedAt?: string
    fingerprints?: Record<string, string>
    responsibility?: Record<string, { owner: string; evidence: string[] }>
    verifiability?: { canVerify: string[]; cannotVerify: string[] }
  } | null
  run: {
    runId: string
    scenarioId: string
    mappingReceipt?: { provenance?: string; mappingApplied?: boolean; counts?: Record<string, number> }
    result: {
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
    }
  } | null
  chain: {
    decisions: Array<Record<string, unknown>>
    proposals: unknown[]
    actions: unknown[]
  } | null
  notes: string[]
}

export function AuditPanel(props: { t: (k: string) => string; apis: Ctx }) {
  const { t, apis } = props
  // 坏形包渲染兜底：复核对象即不可信外部包，一个坏字段不得崩掉整个面板
  const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
  const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object'
  const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '—' : String(v))
  const [pkgFiles, setPkgFiles] = useState<File[]>([])
  const [trustFile, setTrustFile] = useState<File | null>(null)
  const [trustRoot, setTrustRoot] = useState<Record<string, unknown> | null>(null)
  const [runId, setRunId] = useState('')
  const [view, setView] = useState<ReviewView | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const api = apis.remote['ontoRuntime']

  const doReview = async (id: string, root: Record<string, unknown> | null) => {
    const out = unwrap<{ view: ReviewView }>(await api!.reviewAuditPackage({
      runId: id,
      ...(root === null ? {} : { trustRoot: root as never }),
    }))
    setView(out.view)
  }

  const loadTrust = async () => {
    if (!trustFile) return
    setError('')
    try {
      const parsed = JSON.parse(await trustFile.text()) as Record<string, unknown>
      setTrustRoot(parsed)
      setInfo(t('auditTrustLoaded'))
    } catch (e) {
      setTrustRoot(null)
      setError(errText(e))
    }
  }

  const doImport = async () => {
    if (!api || pkgFiles.length === 0) return
    setBusy('import')
    setError('')
    setInfo('')
    try {
      const items: Array<{ name: string; content: string }> = []
      for (const f of pkgFiles) items.push({ name: f.name, content: await f.text() })
      const r = unwrap<{ runId: string; locator: string; files: string[] }>(
        await api.importAuditPackage({ files: items }),
      )
      setRunId(r.runId)
      await doReview(r.runId, trustRoot)
      setInfo(`${t('auditImported')}: ${r.runId}（${r.files.length}）`)
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy('')
    }
  }

  const rerun = async () => {
    if (!api || !runId) return
    setBusy('review')
    setError('')
    try {
      await doReview(runId, trustRoot)
      setInfo(t('auditRerun'))
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy('')
    }
  }

  const checkTable = (title: string, rows: VerifyRow[]) =>
    rows.length === 0
      ? null
      : h(
          Card,
          { title },
          h(Table, {
            columns: [
              { key: 'name', label: t('name'), renderer: (r) => String(r['name'] ?? '') },
              {
                key: 'status',
                label: t('status'),
                renderer: (r) => h(Tag, { text: r['ok'] ? t('passed') : t('failed'), tone: r['ok'] ? 'ok' : 'err' }),
              },
              { key: 'detail', label: t('info'), className: 'ow-mono', renderer: (r) => String(r['detail'] ?? '') },
            ],
            rows: rows.map((r) => ({ name: r.name, ok: r.ok, detail: r.detail })),
            rowKey: (r) => String(r['name']),
          }),
        )

  const res = view?.run?.result ?? null
  const reviewFiles = view?.files ?? []
  const cands = res ? arr(res.candidates).filter(isObj) : []
  const auditChecks = res ? arr(res.audit?.checks).filter(isObj) : []
  const chainDecisions = view?.chain?.decisions ?? []

  return h(
    'div',
    { className: 'ow-card' },
    h('h3', { className: 'ow-h2' }, t('tabAudit')),
    h('div', { className: 'ow-row' }, h(Loading, { text: busy ? `${t('busy')} (${busy})` : '' })),
    h(ErrorBanner, { text: error }),
    h(OkBanner, { text: info }),
    h(
      Card,
      { title: t('auditImport') },
      h('p', { className: 'ow-note' }, t('auditPickHint')),
      h(
        Row,
        null,
        h(Input, {
          type: 'file',
          multiple: true,
          
          style: { flex: 'none', minWidth: 260 },
          onChange: (e: { target: { files: FileList | null } }) =>
            setPkgFiles(e.target.files ? Array.from(e.target.files) : []),
        }),
        h(Button,
          { kind: 'default', disabled: !!busy || pkgFiles.length === 0, onClick: () => void doImport() },
          busy === 'import' ? t('busy') : `${t('auditImportBtn')} (${pkgFiles.length})`,
        ),
      ),
      h(
        Row,
        { label: t('auditTrustRoot') },
        h(Input, {
          type: 'file',
          
          style: { flex: 'none', minWidth: 220 },
          onChange: (e: { target: { files: FileList | null } }) => {
            setTrustFile(e.target.files && e.target.files.length > 0 ? e.target.files[0] : null)
          },
        }),
        h(Button, { kind: 'ghost', disabled: !trustFile, onClick: () => void loadTrust() }, t('auditTrustLoaded')),
        h(Tag, {
          text: trustRoot === null ? t('auditTrustNone') : t('auditTrustLoaded'),
          tone: trustRoot === null ? 'warn' : 'ok',
        }),
        runId
          ? h(Button, { kind: 'ghost', disabled: !!busy, onClick: () => void rerun() }, t('auditRerun'))
          : null,
      ),
      pkgFiles.length > 0 ? h('p', { className: 'ow-note' }, pkgFiles.map((f) => f.name).join(' · ')) : null,
    ),
    view
      ? h(
          'div',
          null,
          h(
            'div',
            { className: 'ow-row' },
            h(Stat, {}, h(IdCell, { value: view.runId }), `（${view.signed ? t('auditP1b') : t('auditP1a')}）`),
            h(Tag, {
              text: `${t('auditReviewTag')}: ${view.reviewOk ? t('passed') : t('failed')}`,
              tone: view.reviewOk ? 'ok' : 'err',
            }),
            h(Tag, {
              text: `${t('auditSigTag')}: ${view.signatureOk === null ? t('auditNotExec') : view.signatureOk ? t('passed') : t('failed')}`,
              tone: view.signatureOk === null ? 'warn' : view.signatureOk ? 'ok' : 'err',
            }),
            res ? h(Tag, { text: t('humanReview'), tone: 'warn' }) : null,
            res
              ? h(Tag, {
                  text: `${t('audit')}: ${res.audit?.passed ? t('passed') : t('failed')}`,
                  tone: res.audit?.passed ? 'ok' : 'err',
                })
              : null,
          ),
          view.notes.length > 0
            ? h(
                Card,
                { title: t('auditNotesTitle') },
                ...view.notes.map((n, i) => h('p', { key: i, className: 'ow-note' }, n)),
              )
            : null,
          h(
            Card,
            { title: t('auditFilesTitle') },
            h(Table, {
              columns: [
                { key: 'name', label: t('name'), renderer: (_, i) => reviewFiles[i].name },
                {
                  key: 'role',
                  label: t('auditRole'),
                  renderer: (_, i) => h(Tag, {
                    text: reviewFiles[i].role === 'unlisted' ? t('auditUnlisted') : reviewFiles[i].role === 'member' ? t('auditRoleMember') : reviewFiles[i].role === 'manifest' ? t('auditRoleManifest') : t('auditRoleSig'),
                    tone: reviewFiles[i].role === 'unlisted' ? 'err' : undefined,
                  }),
                },
                {
                  key: 'sha',
                  label: t('auditSha'),
                  className: 'ow-mono',
                  renderer: (_, i) => reviewFiles[i].present && reviewFiles[i].sha256 ? h(IdCell, { value: reviewFiles[i].sha256, head: 12, tail: 0 }) : reviewFiles[i].present ? '—' : t('auditMissing'),
                },
                {
                  key: 'listed',
                  label: t('auditListed'),
                  className: 'ow-mono',
                  renderer: (_, i) => reviewFiles[i].listedSha256 ? h(IdCell, { value: reviewFiles[i].listedSha256, head: 12, tail: 0 }) : '—',
                },
                {
                  key: 'status',
                  label: t('status'),
                  renderer: (_, i) => h(Tag, { text: reviewFiles[i].ok ? t('passed') : t('failed'), tone: reviewFiles[i].ok ? 'ok' : 'err' }),
                },
              ],
              rows: reviewFiles.map((f) => ({ ...f })),
              rowKey: (_, i) => reviewFiles[i].name,
              emptyRow: false,
            }),
          ),
          checkTable(t('auditChecksTitle'), view.checks),
          checkTable(t('auditSigTitle'), view.signatureChecks),
          view.signatureOk === null ? h('p', { className: 'ow-note' }, t('auditTrustNone')) : null,
          res
            ? h(
                Card,
                { title: t('auditRunTitle') },
                h(Table, {
                  columns: [
                    { key: 'candidateId', label: t('chainCandidateId') },
                    {
                      key: 'riskScore',
                      label: t('riskScore'),
                      renderer: (c) => h(Tag, { text: fmt(c['riskScore'] as number), tone: (c['riskScore'] as number) >= 0.75 ? 'err' : undefined }),
                    },
                    { key: 'hits', label: t('hits'), className: 'ow-mono', renderer: (c) => arr(c['hitRuleIds']).map(str).join('\n') || '—' },
                    {
                      key: 'evidenceChains',
                      label: t('evidenceChains'),
                      className: 'ow-mono',
                      renderer: (c) => arr(c['evidenceChains']).filter(isObj).map((e) => `${str(e['ruleId'])}: ${str(e['evidence'])}`).join('\n') || '—',
                    },
                    {
                      key: 'pending',
                      label: t('pending'),
                      className: 'ow-mono',
                      renderer: (c) => arr(c['pendingChecks']).filter(isObj).map((p) => str(p['note'])).join('\n') || '—',
                    },
                    { key: 'narrative', label: t('narrative'), className: 'ow-mono', renderer: (c) => arr(c['narrative']).map(str).join('\n') },
                  ],
                  rows: cands,
                  rowKey: (c, i) => str(c['candidateId'] ?? i),
                  emptyRow: false,
                }),
                arr(res.excluded).length > 0
                  ? h('p', { className: 'ow-note' }, `${t('excluded')}: ${arr(res.excluded).filter(isObj).map((x) => `${str(x['candidateId'])}←${str(x['ruleId'])}`).join(', ')}`)
                  : null,
                h(Table, {
                  columns: [
                    { key: 'check', label: t('audit'), renderer: (a) => str(a['check']) },
                    {
                      key: 'status',
                      label: t('status'),
                      renderer: (a) => h(Tag, { text: a['closed'] === true ? t('passed') : t('failed'), tone: a['closed'] === true ? 'ok' : 'err' }),
                    },
                    { key: 'detail', label: t('info'), className: 'ow-mono', renderer: (a) => str(a['detail']) },
                  ],
                  rows: auditChecks,
                  rowKey: (a, i) => str(a['check'] ?? i),
                  emptyRow: false,
                }),
                h('p', { className: 'ow-note' }, `${t('auditMapping')}: ${view.run?.mappingReceipt?.provenance ?? '—'} · mappingApplied=${String(view.run?.mappingReceipt?.mappingApplied ?? '—')}`),
              )
            : null,
          chainDecisions.length > 0
            ? h(
                Card,
                { title: t('auditDecisions') },
                h(Table, {
                  columns: [
                    { key: 'decisionId', label: t('chainDecisionId'), renderer: (_, i) => String(chainDecisions[i]['decisionId'] ?? '') },
                    { key: 'decision', label: t('chainDecision'), renderer: (_, i) => String(chainDecisions[i]['decision'] ?? '') },
                    { key: 'reviewer', label: t('chainReviewer'), renderer: (_, i) => String(chainDecisions[i]['reviewer'] ?? '') },
                    { key: 'reason', label: t('info'), className: 'ow-mono', renderer: (_, i) => String(chainDecisions[i]['reason'] ?? '') },
                  ],
                  rows: chainDecisions,
                  rowKey: (d, i) => String(d['decisionId'] ?? i),
                }),
              )
            : null,
          view.manifest
            ? h(
                Card,
                { title: t('auditManifestTitle') },
                h('p', { className: 'ow-mono ow-note' }, (isObj(view.manifest.fingerprints) ? Object.entries(view.manifest.fingerprints) : []).map(([k, v]) => `${k}=${String(v).slice(0, 12)}`).join('  ')),
                ...(isObj(view.manifest.responsibility) ? Object.entries(view.manifest.responsibility) : []).map(([layer, r]) =>
                  h('p', { key: layer, className: 'ow-note' }, `${layer} → ${str(isObj(r) ? r['owner'] : '—')}: ${arr(isObj(r) ? r['evidence'] : []).map(str).join('；') || '—'}`),
                ),
                ...arr(isObj(view.manifest.verifiability) ? view.manifest.verifiability['cannotVerify'] : []).map((c, i) =>
                  h('p', { key: `cv${i}`, className: 'ow-note' }, `${t('auditCannotVerify')}: ${str(c)}`),
                ),
              )
            : null,
        )
      : null,
  )
}
