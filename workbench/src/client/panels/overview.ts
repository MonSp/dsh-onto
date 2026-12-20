/* ─────────────────────────────────────────────────────────────────────────
 * 概览（P2 C1 任务流 IA 默认落点 · 全只读）：
 * 当前包卡（快捷跳转） + 状态板（质量分/校验错误/派生门禁 drift 显式/待审草案/运行记录数）
 * + 待办列表（带跳转） + 精简包表（选中只写 selectedStore，不自动跳转）。
 *
 * 只读数据源白名单：ontoWorkspace.listVersions（父级传入 versions）、
 * ontoValidate.summary、ontoDerive.gate、ontoModel.certificationSummary、
 * ontoKnowledge.listCandidates({packageId})、ontoRuntime.listRuns。
 * 禁用复核队列 wire（actionStore 落盘建库副作用）；禁用 validate/derive/
 * transition 等写盘 wire；不复制 use-status 的 needReviewN —— 只展示「运行记录 N 条」。
 * 首次打开概览不得在 workspace 新建文件（本面板零写调用）。
 * ───────────────────────────────────────────────────────────────────────── */
import { h, useEffect, useState } from '../react'
import type { Ctx } from '../types'
import { Button, Card, Stat, Table, Tag } from '../ui'
import { fmtNum, unwrap, pkgStatusLabel } from '../helpers'
import type { VersionRow } from './packages'

export type OverviewJump = 'model' | 'validate' | 'run' | 'knowledge' | 'packages'

/** 概览面板（只读；不写盘、不建目录）。 */
export function OverviewPanel(props: {
  t: (k: string) => string
  apis: Ctx
  versions: VersionRow[]
  selected: { name: string; version: string } | null
  setSelected: (s: { name: string; version: string } | null) => void
  /** 显式快捷跳转（选包永不自动跳页）。 */
  onJump: (tab: OverviewJump) => void
}) {
  const { t, apis, versions, selected, setSelected, onJump } = props
  const [quality, setQuality] = useState<{ score: string; errors: number; warnings: number } | null>(null)
  const [gate, setGate] = useState<{ ok: boolean; reason: string } | 'error' | null>(null)
  const [cert, setCert] = useState<{ status: string; certified: number; total: number } | null>(null)
  const [drafts, setDrafts] = useState<{ pending: number; total: number } | null>(null)
  const [runN, setRunN] = useState<number | null>(null)

  // 工作区级：运行记录数（只读 listRuns；不做 needReview 口径）
  useEffect(() => {
    const rApi = apis.remote['ontoRuntime']
    if (!rApi) return
    let alive = true
    void (async () => {
      try {
        const out = unwrap<{ runs: Array<Record<string, unknown>> }>(await rApi.listRuns())
        if (alive) setRunN((out.runs ?? []).length)
      } catch {
        if (alive) setRunN(null)
      }
    })()
    return () => {
      alive = false
    }
  }, [apis])

  // 当前包级：质量摘要 / 派生门禁 / 认证三态 / 待审草案（全部只读）
  useEffect(() => {
    if (!selected) {
      setQuality(null)
      setGate(null)
      setCert(null)
      setDrafts(null)
      return
    }
    const { name, version } = selected
    let alive = true
    // 切包先清旧值：新包串行请求在途期间不残留上一包状态板数值（alive 防护保留）
    setQuality(null)
    setGate(null)
    setCert(null)
    setDrafts(null)
    void (async () => {
      const vApi = apis.remote['ontoValidate']
      const dApi = apis.remote['ontoDerive']
      const mApi = apis.remote['ontoModel']
      const kApi = apis.remote['ontoKnowledge']
      if (vApi) {
        try {
          // 只读 summary（不落盘；写盘 validate 不属概览）
          const out = unwrap<{ report: Record<string, unknown> }>(await vApi.summary({ name, version }))
          const rep = out.report
          const errs = Array.isArray(rep['errors']) ? (rep['errors'] as unknown[]) : []
          const warns = Array.isArray(rep['warnings']) ? (rep['warnings'] as unknown[]) : []
          if (alive) setQuality({ score: fmtNum(rep['score'] as number | undefined), errors: errs.length, warnings: warns.length })
        } catch {
          if (alive) setQuality(null)
        }
      }
      if (dApi) {
        try {
          const g = unwrap<Record<string, unknown>>(await dApi.gate({ name, version }))
          if (alive) setGate({ ok: g['ok'] === true, reason: String(g['reason'] ?? '') })
        } catch {
          if (alive) setGate('error')
        }
      } else if (alive) setGate(null)
      if (mApi) {
        try {
          const c = unwrap<{ status: string; certified: number; total: number }>(
            await mApi.certificationSummary({ name, version }),
          )
          if (alive) setCert({ status: c.status, certified: c.certified, total: c.total })
        } catch {
          if (alive) setCert(null)
        }
      }
      if (kApi) {
        try {
          const q = unwrap<{ items: Array<Record<string, unknown>> }>(await kApi.listCandidates({ packageId: name }))
          const items = q.items ?? []
          if (alive) setDrafts({ pending: items.filter((d) => d['status'] === 'pending').length, total: items.length })
        } catch {
          if (alive) setDrafts(null)
        }
      }
    })()
    return () => {
      alive = false
    }
  }, [apis, selected])

  const na = '—'
  const statusTone = (s: string): 'ok' | 'warn' | undefined =>
    s === 'ISSUED' ? 'ok' : s === 'IN_REVIEW' ? 'warn' : undefined
  const cur = selected ? versions.find((v) => v.name === selected.name && v.version === selected.version) ?? null : null
  const certLabel = cert === null ? '' : cert.status === 'certified' ? t('certCertified') : cert.status === 'partial' ? t('certPartial') : t('certPending')
  const gateText = gate === null || gate === 'error'
    ? t('gateUnknown')
    : gate.ok
      ? t('gateOk')
      : `${t('drift')}${gate.reason ? `: ${gate.reason}` : ''}`
  const gateTone: 'ok' | 'warn' | 'err' | undefined = gate === null || gate === 'error' ? undefined : gate.ok ? 'ok' : 'err'

  type Todo = { key: string; text: string; tab: OverviewJump }
  const todos: Todo[] = []
  if (!selected) {
    todos.push({ key: 'pick', text: t('ovTodoPick'), tab: 'packages' })
  } else {
    if (cur && cur.status !== 'ISSUED') {
      todos.push({ key: 'status', text: `${t('status')}: ${pkgStatusLabel(t, cur.status)}`, tab: 'packages' })
    }
    if (quality && quality.errors > 0) {
      todos.push({ key: 'errors', text: `${t('validateErrors')}: ${quality.errors}`, tab: 'validate' })
    }
    if (gate !== null && gate !== 'error' && !gate.ok) {
      todos.push({ key: 'drift', text: `${t('drift')}${gate.reason ? `: ${gate.reason}` : ''}`, tab: 'validate' })
    }
    if (drafts && drafts.pending > 0) {
      todos.push({ key: 'drafts', text: `${t('draftCount')}: ${drafts.pending}`, tab: 'knowledge' })
    }
    if (cert !== null && cert.status !== 'certified') {
      todos.push({ key: 'cert', text: `${t('certTitle')}: ${t('certCountLabel')} ${cert.certified}/${cert.total}`, tab: 'model' })
    }
  }
  const jumpLabel = (tab: OverviewJump): string =>
    tab === 'model' ? t('ovGoModel')
      : tab === 'validate' ? t('ovGoValidate')
        : tab === 'run' ? t('ovGoRun')
          : tab === 'knowledge' ? t('tabKnowledge')
            : t('ovOpenPackages')

  const pkgTable = (limit: number | null) => h(Table, {
    columns: [
      { key: 'name', label: t('name') },
      { key: 'version', label: t('version') },
      { key: 'domain', label: t('domain') },
      {
        key: 'status',
        label: t('status'),
        renderer: (_, i) => h(Tag, { text: pkgStatusLabel(t, versions[i].status), tone: statusTone(versions[i].status) }),
      },
      {
        key: 'actions',
        label: t('actions'),
        renderer: (_, i) => h(Button, {
          kind: 'ghost',
          onClick: () => setSelected({ name: versions[i].name, version: versions[i].version }),
        }, t('select')),
      },
    ],
    rows: (limit === null ? versions : versions.slice(0, limit)).map((v) => ({ name: v.name, version: v.version, domain: v.domain })),
    rowKey: (_, i) => `${versions[i].name}@${versions[i].version}`,
    empty: t('empty'),
  })
  if (!selected) {
    return h(
      'div',
      { className: 'ow-ov' },
      h(
        Card,
        { title: t('ovWelcomeTitle') },
        h('p', { className: 'ow-note', 'data-e2e': 'ov-guide' }, t('ovGuide')),
        h(
          'div',
          { className: 'ow-row' },
          h(Button, { kind: 'primary', 'data-e2e': 'ov-pick-cta', onClick: () => onJump('packages') }, t('ovPickCta')),
        ),
      ),
      h(
        Card,
        { title: t('tabPackages') },
        pkgTable(6),
        h(
          'div',
          { className: 'ow-row', style: { marginTop: 8 } },
          h(Button, { kind: 'ghost', onClick: () => onJump('packages') }, t('ovOpenPackages')),
          h('span', { className: 'ow-note' },
            t('ovVersionCountHint').replace('{shown}', String(Math.min(6, versions.length))).replace('{total}', String(versions.length))),
        ),
      ),
    )
  }
  return h(
    'div',
    { className: 'ow-ov' },
    h('p', { className: 'ow-note', 'data-e2e': 'ov-guide' }, t('ovGuide')),
    // 当前包卡：name@version / 状态 / 域 / 认证 + 显式快捷跳转
    h(
      Card,
      { title: t('selected') },
      selected
        ? h(
            'div',
            { className: 'ow-row' },
            h('b', { className: 'ow-ctx-pkg ow-mono' }, `${selected.name}@${selected.version}`),
            cur ? h(Tag, { text: pkgStatusLabel(t, cur.status), tone: statusTone(cur.status) }) : null,
            cur ? h('span', { className: 'ow-note' }, `${t('domain')}: ${cur.domain}`) : null,
            cert
              ? h(Tag, {
                  text: `${t('certTitle')}: ${t('certCountLabel')} ${cert.certified}/${cert.total}`,
                  tone: cert.status === 'certified' ? 'ok' : cert.status === 'partial' ? 'warn' : undefined,
                })
              : null,
          )
        : h('p', { className: 'ow-note' }, t('ovTodoPick')),
      cert ? h('p', { className: 'ow-note', title: t('certHint') }, t('certHint')) : null,
      selected
        ? h(
            'div',
            { className: 'ow-row' },
            // 显式快捷跳转：已选包时直达建模/校验/运行
            h(Button, { kind: 'default', onClick: () => onJump('model') }, t('ovGoModel')),
            h(Button, { kind: 'ghost', onClick: () => onJump('validate') }, t('ovGoValidate')),
            h(Button, { kind: 'ghost', onClick: () => onJump('run') }, t('ovGoRun')),
          )
        : h(
            'div',
            { className: 'ow-row' },
            h(Button, { kind: 'primary', 'data-e2e': 'ov-pick-cta', onClick: () => onJump('packages') }, t('ovPickCta')),
          ),
    ),
    // 状态板：只读快照（drift 显式上墙；不展示 needReviewN）
    h(
      Card,
      { title: t('statusBoard') },
      h(
        'div',
        { className: 'ow-row' },
        h(Stat, {}, `${t('qualityScore')}: ${quality ? quality.score : na}`),
        h(Stat, {}, `${t('validateErrors')}: ${quality ? quality.errors : na}`),
        h(Stat, { tone: gateTone }, `${t('deriveGate')}: ${gateText}`),
        h(Stat, {}, `${t('draftCount')}: ${drafts ? `${drafts.pending}/${drafts.total}` : na}`),
        h(Stat, {}, `${t('runRecords')}: ${selected && runN !== null ? `${runN}${t('ovRunsUnit')}` : na}`),
      ),
    ),
    // 待办列表：每项带显式跳转
    h(
      Card,
      { title: t('ovTodos') },
      todos.length === 0
        ? h('p', { className: 'ow-note' }, t('ovTodoNone'))
        : h(
            'div',
            null,
            ...todos.map((td) =>
              h(
                'div',
                { key: td.key, className: 'ow-row' },
                h('span', { className: 'ow-note' }, td.text),
                h(Button, { kind: 'ghost', onClick: () => onJump(td.tab) }, jumpLabel(td.tab)),
              ),
            ),
          ),
    ),
    // 精简包表：选中只写 selectedStore，不自动跳转；另有「包管理」入口
    h(
      Card,
      { title: t('tabPackages') },
      h(
        'div',
        { className: 'ow-row' },
        h(Button, { kind: 'ghost', onClick: () => onJump('packages') }, t('ovOpenPackages')),
      ),
      pkgTable(6),
    ),
  )
}
