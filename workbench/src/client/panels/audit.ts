import { h, useState } from '../react'
import type { Ctx } from '../types'
import { Tag, Row, Card, ErrorBanner, OkBanner, Loading, IdCell, Button, Stat, Input, Table, InlineAlert } from '../ui'
import { unwrap, errText, fmt } from '../helpers'

/* ═══════════════════════════════════════════════════════════════
 * 审计复核（raas 信号②复核面）：导入外部审计包 → 对账/验签检查行 → 人审面
 * 独立性三条件由 wire 层保证：纯读包、检查行可复现、信任根带外（不传显式未执行）
 * W8 交互重做：上传卡化（文件名 chip/数量/清空/拖拽）+ 示例骨架（内联构造，
 * 浏览器读不到仓库 examples/）+ ✓✗ 清单（失败项高亮前置、通过项弱化）+
 * 复核结论摘要（首屏状态板：能不能信一眼可见）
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
        checks: Array<{ check: string; closed: boolean; detail: string; blocking?: boolean }>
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

/** ✓✗ 清单项（name/ok/detail 归一形状；坏形字段经 str/===true 兜底）。 */
type CheckItem = { name: string; ok: boolean; detail: string }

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
  // W8 上传卡：原生 file input 重挂计数（清空后防残留 FileList/文件名显示）
  const [history, setHistory] = useState<Array<{ runId: string; ok: boolean; at: string }>>([])
  const [pkgInputKey, setPkgInputKey] = useState(0)
  const [trustInputKey, setTrustInputKey] = useState(0)
  const api = apis.remote['ontoRuntime']

  const doReview = async (id: string, root: Record<string, unknown> | null) => {
    const out = unwrap<{ view: ReviewView }>(await api!.reviewAuditPackage({
      runId: id,
      ...(root === null ? {} : { trustRoot: root as never }),
    }))
    setView(out.view)
    setHistory((prev) => [{ runId: out.view.runId, ok: out.view.reviewOk === true, at: new Date().toISOString() }, ...prev].slice(0, 8))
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

  const clearPkgFiles = (): void => {
    setPkgFiles([])
    setPkgInputKey((k) => k + 1)
  }
  const clearTrust = (): void => {
    setTrustFile(null)
    // 卸载已解析信任根：Tag 回「未提供」、重新复核后验签回「未执行」（不需整页重载）
    setTrustRoot(null)
    setTrustInputKey((k) => k + 1)
  }

  /* W8 示例骨架：内联构造最小合法审计包（run/report/chain/manifest/sig 五件套）——
   * 浏览器读不到仓库 examples/（P2 拍板 D4），全部内联；文件 sha256 与
   * ruleFingerprint（ruleBasisDigest 同构规范串）现算，九条检查行可全绿；
   * 签名块为示意（sig 占位）——验签仍需带外信任根，未提供显式「未执行」。 */
  const sha256Hex = async (text: string): Promise<string> => {
    const subtle = globalThis.crypto?.subtle
    if (!subtle) throw new Error(t('auditSampleNoCrypto'))
    const buf = await subtle.digest('SHA-256', new TextEncoder().encode(text))
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('')
  }

  const buildSampleFiles = async (): Promise<File[]> => {
    const sid = 'run-sample0001'
    const startedAt = '2026-12-01T00:00:00.000Z'
    const savedAt = '2026-12-01T00:01:00.000Z'
    const exportedAt = '2026-12-01T00:02:00.000Z'
    const hitTs = '2026-12-01T00:00:01.000Z'
    const dataset = {
      objects: [{ id: 'OBJ-SAMPLE-A:1', type: 'OBJ-SAMPLE-A', attrs: {} }],
      relations: [],
      behaviors: [],
      candidates: [{ candidateId: 'CAND-SAMPLE-001', objectRef: 'OBJ-SAMPLE-A:1', features: { f1: 1 }, tags: [] }],
      provenance: 'file',
    }
    const datasetDigest = await sha256Hex(JSON.stringify(dataset))
    // ruleBasisDigest(actionCanonical) 同构：键序稳定、ruleHitLog 只取 ruleId/score 排序
    const ruleFingerprint = await sha256Hex(
      `{"action":"review-rule-basis","package":"sample-audit@1.0.0","ruleHitLog":[{"ruleId":"RULE-SAMPLE-S1","score":0.5}]}`,
    )
    const evidence = t('auditSampleEvidence')
    const note = t('auditSampleNote')
    const narrative = t('auditSampleNarrative')
    const auditChecks = [
      { check: 'O1_CLOSED', closed: true, detail: t('auditSampleO1') },
      { check: 'O2_CLOSED', closed: true, detail: t('auditSampleO2') },
      { check: 'O3_CLOSED', closed: true, detail: t('auditSampleO3') },
      // 附加项未闭合是诚实数据态（真实运行常态）——✓✗ 清单的失败高亮演示项；
      // blocking:false 显式提示项（引擎输出形状 core/src/audit.ts DATA_TRUST）：不参与 passed
      { check: 'DATA_TRUST', closed: false, blocking: false, detail: t('auditSampleDataTrust') },
    ]
    const run = {
      runId: sid,
      package: { name: 'sample-audit', version: '1.0.0' },
      scenarioId: 'SCN-SAMPLE-AUDIT',
      startedAt,
      savedAt,
      datasetDigest,
      datasetSummary: { objects: 1, relations: 0, behaviors: 0, candidates: 1 },
      redlines: [],
      mappingReceipt: {
        receiptVersion: 1,
        provenance: 'file',
        mappingApplied: false,
        counts: { objects: 1, relations: 0, behaviors: 0, candidates: 1 },
        datasetDigest,
        issuedAt: savedAt,
      },
      result: {
        runId: sid,
        scenarioId: 'SCN-SAMPLE-AUDIT',
        startedAt,
        candidates: [
          {
            candidateId: 'CAND-SAMPLE-001',
            objectRef: 'OBJ-SAMPLE-A:1',
            riskScore: 0.5,
            hitRuleIds: ['RULE-SAMPLE-S1'],
            evidenceChains: [{ ruleId: 'RULE-SAMPLE-S1', score: 0.5, evidence }],
            narrative: [narrative],
            pendingChecks: [{ note }],
            pendingVerification: true,
          },
        ],
        excluded: [],
        humanReviewRequired: true,
        reviewGate: { threshold: 0.75, required: true, requireReviewFor: [] },
        ruleHitLog: [{ ruleId: 'RULE-SAMPLE-S1', candidateId: 'CAND-SAMPLE-001', score: 0.5, ts: hitTs }],
        audit: { checks: auditChecks, forbiddenPhraseHits: [], passed: true },
      },
    }
    // 报表与 buildRunReport(run) 纯投影同构（键序无关对照）——report-same-source 可全绿
    const report = {
      runRef: {
        runId: sid,
        package: { name: 'sample-audit', version: '1.0.0' },
        scenarioId: 'SCN-SAMPLE-AUDIT',
        startedAt,
        savedAt,
      },
      summary: {
        candidateCount: 1,
        excludedCount: 0,
        maxRiskScore: 0.5,
        hitRuleCount: 1,
        humanReviewRequired: true,
        reviewGate: { threshold: 0.75, required: true, requireReviewFor: [] },
        auditPassed: true,
        datasetSummary: { objects: 1, relations: 0, behaviors: 0, candidates: 1 },
      },
      candidates: [
        {
          candidateId: 'CAND-SAMPLE-001',
          objectRef: 'OBJ-SAMPLE-A:1',
          riskScore: 0.5,
          hitRuleIds: ['RULE-SAMPLE-S1'],
          hitRuleCount: 1,
          evidenceChains: [{ ruleId: 'RULE-SAMPLE-S1', score: 0.5, evidence }],
          evidenceCount: 1,
          narrative: [narrative],
          pendingChecks: [{ note }],
          pendingVerification: true,
        },
      ],
      excluded: [],
      ruleHitLog: [{ ruleId: 'RULE-SAMPLE-S1', candidateId: 'CAND-SAMPLE-001', score: 0.5, ts: hitTs }],
      audit: { checks: auditChecks, passed: true },
    }
    const chain = {
      runId: sid,
      decisions: [
        {
          decisionId: 'dec-sample-0001',
          runId: sid,
          decision: 'returned',
          reviewer: 'host:demo-reviewer',
          reason: t('auditSampleDecReason'),
          ruleFingerprint,
          createdAt: exportedAt,
        },
      ],
      proposals: [],
      actions: [],
    }
    const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`
    const runText = json(run)
    const reportText = json(report)
    const chainText = json(chain)
    const members: Array<{ name: string; text: string }> = [
      { name: `${sid}.json`, text: runText },
      { name: `${sid}-report.json`, text: reportText },
      { name: `${sid}-chain.json`, text: chainText },
    ]
    const files: Array<{ name: string; sha256: string; bytes: number }> = []
    for (const m of members) {
      files.push({
        name: m.name,
        sha256: await sha256Hex(m.text),
        bytes: new TextEncoder().encode(m.text).length,
      })
    }
    const manifest = {
      kind: 'RunExportManifest',
      runId: sid,
      package: { name: 'sample-audit', version: '1.0.0' },
      scenarioId: 'SCN-SAMPLE-AUDIT',
      exportedAt,
      files,
      fingerprints: { datasetDigest, ruleFingerprint },
      humanReviewRequired: true,
      responsibility: {
        process: {
          owner: 'platform',
          evidence: ['run.json#/mappingReceipt', 'run.json#/result/ruleHitLog', 'run.json#/result/audit', 'manifest.json#/fingerprints'],
        },
        determination: { owner: 'human-reviewer', evidence: ['chain.json#/decisions[]'] },
        data: { owner: 'customer', evidence: ['run.json#/mappingReceipt/provenance', 'run.json#/mappingReceipt/sourceAnchor'] },
      },
      verifiability: {
        canVerify: [t('auditSampleCanVerify')],
        cannotVerify: [t('auditSampleCannotVerify')],
      },
      signature: { keyId: 'key-sample01', alg: 'ed25519', file: `${sid}-manifest.sig.json` },
    }
    const manifestText = json(manifest)
    const sigText = json({
      kind: 'ManifestSignature',
      signedFile: `${sid}-manifest.json`,
      signedSha256: await sha256Hex(manifestText),
      keyId: 'key-sample01',
      alg: 'ed25519',
      createdAt: exportedAt,
      // 示意签名块（sig 占位）：P1b 口径演示——真验签失败是诚实结果，不冒充通过
      sig: '',
    })
    return [...members.map((m) => ({ name: m.name, text: m.text })),
      { name: `${sid}-manifest.json`, text: manifestText },
      { name: `${sid}-manifest.sig.json`, text: sigText },
    ].map((f) => new File([f.text], f.name, { type: 'application/json' }))
  }

  const fillSample = async () => {
    setBusy('sample')
    setError('')
    setInfo('')
    try {
      const files = await buildSampleFiles()
      setPkgFiles(files)
      setPkgInputKey((k) => k + 1)
      setInfo(t('auditSampleFilled'))
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy('')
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

  // W8 ✓✗ 清单：失败项高亮前置（InlineAlert err），通过项弱化；摘要行「几项没过」一眼可见
  const checkList = (title: string, rows: CheckItem[]) => {
    if (rows.length === 0) return null
    const failed = rows.filter((r) => !r.ok)
    const passedN = rows.length - failed.length
    return h(
      Card,
      { title },
      h(
        'div',
        { className: 'ow-row' },
        h(Tag, { text: `✓ ${passedN} ${t('passed')}`, tone: 'ok' }),
        failed.length > 0
          ? h(Tag, { text: `✗ ${failed.length} ${t('failed')}`, tone: 'err' })
          : h(Tag, { text: t('auditAllPassed'), tone: 'ok' }),
      ),
      ...failed.map((r, i) =>
        h(
          InlineAlert,
          { key: `x${i}`, tone: 'err' },
          h(
            'div',
            { className: 'ow-row' },
            h(Tag, { text: `✗ ${r.name}`, tone: 'err' }),
            h('span', { className: 'ow-mono ow-note' }, r.detail),
          ),
        ),
      ),
      ...rows.filter((r) => r.ok).map((r, i) =>
        h(
          'div',
          { key: `o${i}`, className: 'ow-row', style: { opacity: 0.75 } },
          h(Tag, { text: `✓ ${r.name}` }),
          h('span', { className: 'ow-mono ow-note' }, r.detail),
        ),
      ),
    )
  }

  /** 检查行归一（name/ok ↔ check/closed 两形；坏形元素逐字段兜底，不崩清单）。 */
  const toCheckItems = (rowsRaw: unknown, nameKey: string, okKey: string): CheckItem[] =>
    arr(rowsRaw)
      .filter(isObj)
      .map((r) => ({ name: str(r[nameKey]), ok: r[okKey] === true, detail: str(r['detail']) }))

  const res = view?.run?.result ?? null
  const reviewFiles = arr(view?.files).filter(isObj) as unknown as FileRow[]
  const cands = res ? arr(res.candidates).filter(isObj) : []
  const auditChecks = res ? arr(res.audit?.checks).filter(isObj) : []
  const chainDecisions = arr(view?.chain?.decisions).filter(isObj)
  const checkItems = toCheckItems(view?.checks, 'name', 'ok')
  const sigItems = toCheckItems(view?.signatureChecks, 'name', 'ok')
  const auditItems = toCheckItems(auditChecks, 'check', 'closed')
  const failN = [...checkItems, ...sigItems, ...auditItems].filter((r) => !r.ok).length
  // 对账态：包内文件逐项对账（files 表）；空表显式「未执行」
  const reconState = reviewFiles.length === 0 ? 'none' : reviewFiles.every((f) => f.ok) ? 'ok' : 'fail'

  return h(
    'div',
    { className: 'ow-card' },
    h('h3', { className: 'ow-h2' }, t('tabAudit')),
    h('p', { className: 'ow-note' }, t('auditIntro')),
    h('p', { className: 'ow-steps-row' }, t('auditSteps')),
    h('div', { className: 'ow-row' }, h(Loading, { text: busy ? `${t('busy')} (${busy})` : '' })),
    h(ErrorBanner, { text: error }),
    h(OkBanner, { text: info }),
    h(
      Card,
      { title: t('auditHistoryTitle') },
      history.length === 0
        ? h('div', null,
            h('p', { className: 'ow-note' }, t('auditHistoryEmpty')),
            h('p', { className: 'ow-note' }, t('auditSampleBanner')),
            h(Table, {
              columns: [
                { key: 'run', label: t('runId'), renderer: () => h('span', { className: 'ow-mono' }, 'run-8f21c0a4') },
                { key: 'ok', label: t('auditReviewTag'), renderer: () => h(Tag, { text: `${t('auditSampleTag')} · ${t('passed')}` }) },
                { key: 'at', label: t('savedAt'), renderer: () => '12-21 07:10' },
              ],
              rows: [{ runId: 'run-8f21c0a4' }],
              rowKey: () => 'audit-sample-row',
              emptyRow: false,
            }),
            h('p', { className: 'ow-note' }, t('auditHistorySample')))
        : h(Table, {
            columns: [
              { key: 'run', label: t('runId'), renderer: (_, i) => h(IdCell, { value: history[i].runId }) },
              {
                key: 'ok',
                label: t('auditReviewTag'),
                renderer: (_, i) => h(Tag, { text: history[i].ok ? t('passed') : t('failed'), tone: history[i].ok ? 'ok' : 'err' }),
              },
              { key: 'at', label: t('savedAt'), renderer: (_, i) => history[i].at.slice(0, 19).replace('T', ' ') },
            ],
            rows: history.map((r) => ({ runId: r.runId })),
            rowKey: (_, i) => `${history[i].runId}-${history[i].at}`,
            emptyRow: false,
          }),
    ),
    h(
      Card,
      { title: t('auditImport') },
      h('p', { className: 'ow-note' }, t('auditPickHint')),
      // W8 上传卡 ①：审计包文件（多选）——选择/拖拽 → 文件名 chip + 数量 + 清空
      h(
        'div',
        {
          className: 'ow-form',
          onDragOver: (e: { preventDefault: () => void }) => e.preventDefault(),
          onDrop: (e: { preventDefault: () => void; dataTransfer?: { files?: FileList | null } }) => {
            e.preventDefault()
            const fs = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : []
            if (fs.length > 0) {
              setPkgFiles(fs)
              setPkgInputKey((k) => k + 1)
            }
          },
        },
        h(
          Row,
          { label: t('auditFilesLabel') },
          h(Input, {
            key: `audit-pkg-${pkgInputKey}`,
            type: 'file',
            multiple: true,
            'aria-label': t('auditFilesLabel'),
            style: { flex: 'none', minWidth: 260 },
            onChange: (e: { target: { files: FileList | null } }) =>
              setPkgFiles(e.target.files ? Array.from(e.target.files) : []),
          }),
          h(Button, { kind: 'ghost', disabled: !!busy, onClick: () => void fillSample() }, t('auditSampleBtn')),
          h(Button,
            { kind: 'default', disabled: !!busy || pkgFiles.length === 0, onClick: () => void doImport() },
            busy === 'import' ? t('busy') : `${t('auditImportBtn')} (${pkgFiles.length})`,
          ),
        ),
        h('p', { className: 'ow-note' }, t('auditDropHint')),
        h('p', { className: 'ow-note' }, t('auditSampleHint')),
        pkgFiles.length > 0
          ? h(
              'div',
              { className: 'ow-row' },
              h(Tag, { text: `${t('auditSelCount')}: ${pkgFiles.length}`, tone: 'ok' }),
              ...pkgFiles.map((f, i) => h(Tag, { key: `${f.name}_${i}`, text: f.name })),
              h(Button, { kind: 'ghost', disabled: !!busy, onClick: clearPkgFiles }, t('clearSel')),
            )
          : null,
      ),
      // W8 上传卡 ②：信任根（带外单文件）——折叠为高级选项
      h(
        'details',
        { className: 'ow-adv', 'data-e2e': 'audit-adv-trust' },
        h('summary', null, t('auditAdvTrust')),
              h(
        'div',
        {
          className: 'ow-form',
          onDragOver: (e: { preventDefault: () => void }) => e.preventDefault(),
          onDrop: (e: { preventDefault: () => void; dataTransfer?: { files?: FileList | null } }) => {
            e.preventDefault()
            const fs = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0
              ? e.dataTransfer.files[0]
              : null
            if (fs) {
              setTrustFile(fs)
              setTrustInputKey((k) => k + 1)
            }
          },
        },
        h(
          Row,
          { label: t('auditTrustRoot') },
          h(Input, {
            key: `audit-trust-${trustInputKey}`,
            type: 'file',
            'aria-label': t('auditTrustRoot'),
            style: { flex: 'none', minWidth: 220 },
            onChange: (e: { target: { files: FileList | null } }) => {
              setTrustFile(e.target.files && e.target.files.length > 0 ? e.target.files[0] : null)
            },
          }),
          h(Button, { kind: 'ghost', disabled: !trustFile, onClick: () => void loadTrust() }, t('auditTrustLoaded')),
          trustFile ? h(Button, { kind: 'ghost', disabled: !!busy, onClick: clearTrust }, t('clearSel')) : null,
          h(Tag, {
            text: trustRoot === null ? t('auditTrustNone') : t('auditTrustLoaded'),
            tone: trustRoot === null ? 'warn' : 'ok',
          }),
          runId
            ? h(Button, { kind: 'ghost', disabled: !!busy, onClick: () => void rerun() }, t('auditRerun'))
            : null,
        ),
      ),
      ),
    ),
    view
      ? h(
          'div',
          null,
          // W8 复核结论摘要（首屏状态板）：这个包能不能信——口径/各态/失败项计数一眼可见
          h(
            Card,
            { title: t('auditSummaryTitle') },
            // humanReviewRequired 口径不弱化：「需人工复核」Tag 上提摘要板顶部警示位
            res ? h(InlineAlert, { tone: 'warn' }, h(Tag, { text: t('humanReview'), tone: 'warn' })) : null,
            h(
              'div',
              { className: 'ow-row' },
              h(Stat, {}, h(IdCell, { value: str(view.runId) }), `（${view.signed ? t('auditP1b') : t('auditP1a')}）`),
              h(Tag, { text: `${t('auditFailTotal')}: ${failN}`, tone: failN > 0 ? 'err' : 'ok' }),
              h(Tag, {
                text: `${t('auditReviewTag')}: ${view.reviewOk ? t('passed') : t('failed')}`,
                tone: view.reviewOk ? 'ok' : 'err',
              }),
            ),
            h(
              'div',
              { className: 'ow-row' },
              h(Tag, {
                text: `${t('auditSignedTag')}: ${view.signed ? t('auditSignedYes') : t('auditSignedNo')}`,
                tone: view.signed ? 'ok' : 'warn',
              }),
              h(Tag, {
                text: `${t('auditSigTag')}: ${view.signatureOk === null ? t('auditNotExec') : view.signatureOk ? t('passed') : t('failed')}`,
                tone: view.signatureOk === null ? 'warn' : view.signatureOk ? 'ok' : 'err',
              }),
              h(Tag, {
                text: `${t('auditReconTag')}: ${reconState === 'none' ? t('auditNotExec') : reconState === 'ok' ? t('passed') : t('failed')}`,
                tone: reconState === 'none' ? 'warn' : reconState === 'ok' ? 'ok' : 'err',
              }),
              res
                ? h(Tag, {
                    text: `${t('audit')}: ${res.audit?.passed === true ? t('passed') : t('failed')}`,
                    tone: res.audit?.passed === true ? 'ok' : 'err',
                  })
                : null,
            ),
          ),
          arr(view.notes).length > 0
            ? h(
                Card,
                { title: t('auditNotesTitle') },
                ...arr(view.notes).map((n, i) => h('p', { key: i, className: 'ow-note' }, str(n))),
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
          checkList(t('auditChecksTitle'), checkItems),
          checkList(t('auditSigTitle'), sigItems),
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
                checkList(t('auditChecks'), auditItems),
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
