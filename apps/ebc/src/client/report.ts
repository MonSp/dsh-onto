/**
 * A2UI 1.0 子集报表渲染（spec chat-run-report S2.5）：
 * 读 toolview meta（runRef+surface）→ wire getRunReport 受权取数 → 按绑定解析渲染；
 * 事件只做筛选（含表头排序）/展开/跳转；渲染或取数失败回退工具文本。
 * surface 校验与 core 共用同一实现（@dsh-onto/core/surface 纯子路径）。
 */
import { h, useState, useEffect, Component } from './react'
import type { ReactNode } from './types'
import { fmtNum } from './ui/helpers'
import {
  bindPointer,
  buildDefaultReportSurface,
  validateReportSurface,
  type A2uiSurfaceMessage,
  type SurfaceNode,
} from '@dsh-onto/core/surface'
import {
  evalWhen,
  projectChartGroups,
  projectChartPoints,
  projectChartSeries,
  projectChartStacks,
  resolveReportPointer,
  type ReportWhen,
  type RunReport,
} from '@dsh-onto/core/report'
import { diffCandidatePresence, diffHeadlineOf, diffViewOf, type RunDiffView } from '@dsh-onto/core/diffview'
import { UI_MAP } from '../uimap'

type T = (key: string) => string

/* ── 六证据态标签（吸收清单 P2，单点口径）：业务页证据链/叙述行与对比格共用 ── */

/** 证据态值 → locale 键；词表单点在 core EvidenceState（观测/计算/建模/预测/建议/承诺）。 */
const EVIDENCE_STATE_KEY: Record<string, string> = {
  observed: 'evObserved',
  computed: 'evComputed',
  modeled: 'evModeled',
  predicted: 'evPredicted',
  recommended: 'evRecommended',
  committed: 'evCommitted',
}

/** 证据态前缀标签：缺失（旧记录）/null=缺省 → [未标注] 显式；未知态如实回显词面，不装懂。 */
export function evidenceStateTag(t: T, state: string | null | undefined): string {
  if (state === undefined || state === null || state === '') return t('evUnmarked')
  const key = EVIDENCE_STATE_KEY[state]
  return key === undefined ? String(state) : t(key)
}

/**
 * 对比面证据态格（断链④）：标注本地化短词 `|` 拼接（不裸显英文枚举）；
 * 候选缺席侧「—」与在场未标注（显式「未标注」）两义分列，不合并。
 */
export function evidenceStatesCell(t: T, states: readonly (string | null | undefined)[] | null | undefined): string {
  if (states === undefined || states === null) return '—'
  const counts = new Map<string, number>()
  for (const s of states) {
    const label = s === undefined || s === null || s === '' ? t('evUnmarked') : (EVIDENCE_STATE_KEY[s] === undefined ? String(s) : t(EVIDENCE_STATE_KEY[s]))
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const parts = [...counts.entries()].map(([label, n]) => (n > 1 ? `${label}×${n}` : label))
  return parts.join('、') || t('evUnmarked')
}

export interface ToolResultContentBlock {
  type: string
  text?: string
}

export interface ToolViewProps {
  phase: 'preparing' | 'start' | 'result'
  block: {
    name?: string
    content?: readonly ToolResultContentBlock[]
    isError?: boolean
    meta?: unknown
    args?: unknown
  }
}

interface ReportMeta {
  runRef: { runId: string }
  surface: unknown
  surfaceSource: string
}

interface ReportApi {
  getRunReport(request: { runId: string }): Promise<unknown>
}

function unwrap<T2>(result: unknown): T2 {
  if (result && typeof result === 'object' && 'ok' in (result as Record<string, unknown>)) {
    const r = result as {
      ok: boolean
      value?: T2
      error?: { message: string; code?: string; details?: { origCode?: string } }
    }
    if (r.ok) return r.value as T2
    const code = r.error?.details?.origCode ?? r.error?.code
    const msg = r.error?.message ?? 'remote error'
    throw new Error(code ? `${code}: ${msg}` : msg)
  }
  return result as T2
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

export function fallbackText(block: ToolViewProps['block']): string {
  return (block.content ?? [])
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('\n')
}

function parseMeta(meta: unknown): ReportMeta | null {
  if (meta === null || typeof meta !== 'object') return null
  const m = meta as Record<string, unknown>
  const runRef = m.runRef
  if (runRef === null || typeof runRef !== 'object') return null
  const runId = (runRef as Record<string, unknown>).runId
  if (typeof runId !== 'string' || runId === '') return null
  return { runRef: { runId }, surface: m.surface, surfaceSource: String(m.surfaceSource ?? '') }
}

/** 对象引用 → 业务可读标签（对象名 · 实例号）；原始引用保留在 title/技术详情。 */
function friendlyObjectRef(ref: string): string {
  const at = ref.indexOf(':')
  if (at <= 0) return ref
  const name = UI_MAP.objects[ref.slice(0, at)]?.name
  return name === undefined || name === '' ? ref : `${name} · ${ref.slice(at + 1)}`
}

function fmtValue(v: unknown): string {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'number') return fmtNum(v)
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  if (Array.isArray(v)) {
    return v
      .map((x) => (x !== null && typeof x === 'object' ? JSON.stringify(x) : fmtValue(x)))
      .join(', ')
  }
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

/** 图表轴标签截断（P3 A1）：放宽到 12 字上限（原 7 字），按码点截断防劈代理对；完整文本保留在 <title> tooltip。 */
function chartLabel(s: string, max = 12): string {
  const cps = Array.from(s)
  return cps.length > max ? `${cps.slice(0, max - 1).join('')}…` : s
}

/** Unicode Emoji_Presentation 的 BMP 区间（默认 emoji 表现字符；astral 段另由 cp>=0x10000 覆盖）。 */
const BMP_EMOJI_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x231a, 0x231b], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3],
  [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f],
  [0x2693, 0x2693], [0x26a1, 0x26a1], [0x26aa, 0x26ab], [0x26bd, 0x26be],
  [0x26c4, 0x26c5], [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea],
  [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa], [0x26fd, 0x26fd],
  [0x2705, 0x2705], [0x270a, 0x270b], [0x2728, 0x2728], [0x274c, 0x274c],
  [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797],
  [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50],
  [0x2b55, 0x2b55], [0x3030, 0x3030], [0x303d, 0x303d], [0x3297, 0x3297],
  [0x3299, 0x3299],
]

/** 9px 字号标签估宽（按字形分档的保守上界：astral + BMP emoji 实测≈12.36px 取 13、宽字形 W/M/@、大写、小写、数字、CJK/全角），用于按标签长度定列宽。 */
function chartTextW(s: string): number {
  let w = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp >= 0x10000) w += 13
    else if (BMP_EMOJI_RANGES.some(([a, b]) => cp >= a && cp <= b)) w += 13
    else if (cp >= 0x2e80) w += 10
    else if (cp >= 0x2000) w += 9.5
    else if (cp >= 0x80) w += 7
    else if (ch === 'W' || ch === 'M' || ch === '@') w += 9
    else if (ch === 'm' || ch === 'w') w += 8
    else if (cp >= 0x41 && cp <= 0x5a) w += 7
    else if (ch === '%' || ch === '&' || ch === '+' || ch === '~') w += 7.5
    else if (cp >= 0x61 && cp <= 0x7a) w += 5.5
    else if (cp >= 0x30 && cp <= 0x39) w += 5.5
    else w += 6
  }
  return w
}

/** 列宽 = 最长截断标签估宽 + 间隙（不小于 min，最终仍受总宽下限 120 兜底）。 */
function chartColW(labels: string[], min: number, gap: number): number {
  let max = 0
  for (const l of labels) max = Math.max(max, chartTextW(chartLabel(l)))
  return Math.max(min, max + gap)
}

function listItems(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

/** 表格筛选数值化：空白串/布尔/非有限 → null（不可判定不满足，堵 Number(null)=0）。 */
function filterNum(v: unknown): number | null {
  const n =
    typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) ? n : null
}

/** 表格 eq/ne 原始值比较：数值字段按数值同型命中（fmtValue 仅展示，格式化变化不影响筛选）；其余回退旧格式化口径。 */
function filterEq(v: unknown, target: unknown): boolean {
  const nt = filterNum(target)
  if (typeof v === 'number' && nt !== null) return v === nt
  const a = typeof v === 'number' ? String(v) : fmtValue(v)
  const b = typeof target === 'number' ? String(target) : fmtValue(target)
  return a === b
}

/** 表格单元格按列类型渲染（report-extras S2.2）：bar/badge/delta/num/text。 */
function renderCell(value: unknown, type: unknown): ReactNode {
  const t = String(type ?? 'text')
  if (t === 'bar') {
    const n = typeof value === 'number' && Number.isFinite(value) ? value : null
    // 约定：≤1 视为比例（1 = 100%），>1 视为百分数
    const pct = n === null ? 0 : Math.max(0, Math.min(100, n <= 1 ? n * 100 : n))
    return h(
      'div',
      { className: 'txri-cellbar' },
      h('div', { className: 'txri-pfill', style: { width: `${pct}%` } }),
      h('span', { className: 'txri-note' }, fmtValue(value)),
    )
  }
  if (t === 'badge') {
    return h('span', { className: 'tag' }, fmtValue(value))
  }
  if (t === 'delta') {
    const s = fmtValue(value)
    const trimmed = s.trim()
    const neg = trimmed.startsWith('-')
    const pos = trimmed.startsWith('+') || (typeof value === 'number' && value > 0)
    return h('span', { className: neg ? 'txri-err' : pos ? 'txri-ok' : undefined }, s)
  }
  return fmtValue(value)
}

/** Stat 微趋势（report-extras S2.3）：序列绑定旁路小折线，断线语义同图表。 */
function renderSpark(spark: Record<string, unknown>, ctx: RenderCtx): ReactNode {
  const { points, segments } = projectChartPoints(
    ctx.report,
    bindPointer(spark.rowsBind) ?? '/',
    '',
    String(spark.valueField ?? ''),
  )
  if (points.length < 2) return null
  const w = 56
  const h2 = 16
  const max = Math.max(...points.map((p) => p.value))
  const min = Math.min(...points.map((p) => p.value))
  const span = max - min || 1
  const x = (i: number) => (i * w) / (points.length - 1)
  const y = (v: number) => h2 - 1 - ((v - min) / span) * (h2 - 2)
  let idx = 0
  const ds = segments.map((seg) => {
    const d = seg
      .map((p, j) => `${j === 0 ? 'M' : 'L'}${x(idx + j).toFixed(1)},${y(p.value).toFixed(1)}`)
      .join(' ')
    idx += seg.length
    return d
  })
  return h(
    'svg',
    { className: 'txri-spark', viewBox: `0 0 ${w} ${h2}`, width: w, height: h2, 'aria-hidden': true },
    ...ds.map((d, i) => h('path', { key: i, d, fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinejoin: 'round' })),
  )
}

interface RenderCtx {
  report: RunReport
  t: T
  navigate: () => void
  /** 交互件本地状态（input/select）；when.field 与 Table.filterBy 读它。 */
  uiState: Readonly<Record<string, string>>
  setUi: (next: Record<string, string>) => void
  /** 对比上下文（Compare 专件数据源；仅 show_run_diff/报表页对比面注入）。 */
  diff?: RunDiffView
}

function renderBound(props: Record<string, unknown>, ctx: RenderCtx): ReactNode {
  const pointer = bindPointer(props.bind)
  if (pointer === null) return fmtValue(null)
  return fmtValue(resolveReportPointer(ctx.report, pointer))
}

function renderListBlock(items: unknown[], t: T): ReactNode {
  if (items.length === 0) return h('p', { className: 'txri-note' }, '—')
  return h(
    'ul',
    null,
    ...items.map((it, i) => {
      if (it === null || typeof it !== 'object') return h('li', { key: i }, fmtValue(it))
      const rec = it as Record<string, unknown>
      const parts = Object.entries(rec).map(([k, v]) => `${k}: ${fmtValue(v)}`)
      return h('li', { key: i, className: 'txri-mono' }, parts.join(' · ') || t('evidenceEmpty'))
    }),
  )
}

function ruleNameOf(id: string): string {
  const names = (UI_MAP as { ruleNames?: Record<string, string> }).ruleNames
  const n = names?.[id]
  return n === undefined || n === '' ? id : n
}

function ReportTable(props: { node: SurfaceNode; ctx: RenderCtx }): ReactNode {
  const { node, ctx } = props
  const t = ctx.t
  const p = (node.props ?? {}) as Record<string, unknown>
  let columns = Array.isArray(p.columns)
    ? (p.columns as Array<Record<string, unknown>>).filter(
        (c) => c !== null && typeof c === 'object' && typeof c.field === 'string',
      )
    : []
  const rowsRaw = listItems(resolveReportPointer(ctx.report, bindPointer(p.rowsBind) ?? '/'))
  const declaredSort = (p.sort ?? null) as { field: string; dir: 'asc' | 'desc' } | null
  const [sort, setSort] = useState<{ field: string; dir: 'asc' | 'desc' } | null>(
    declaredSort && typeof declaredSort.field === 'string' ? declaredSort : null,
  )
  const [query, setQuery] = useState('')
  const [copied, setCopied] = useState('')
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const expandField = typeof p.expandField === 'string' ? p.expandField : ''
  const filter = (p.filter ?? null) as { field: string; op: string; value: unknown } | null

  let rows = rowsRaw.filter((r) => r !== null && typeof r === 'object') as Array<Record<string, unknown>>
  if (filter !== null && typeof filter.field === 'string') {
    rows = rows.filter((r) => {
      const v = r[filter.field]
      const s = fmtValue(v)
      switch (filter.op) {
        case 'eq':
          return filterEq(v, filter.value)
        case 'ne':
          return !filterEq(v, filter.value)
        case 'gte':
        case 'lte': {
          // 可空判空族：null/空白串/布尔不可判定 → 不满足（堵 Number(null)=0 当 0 分）
          const nv = filterNum(v)
          const nf = filterNum(filter.value)
          if (nv === null || nf === null) return false
          return filter.op === 'gte' ? nv >= nf : nv <= nf
        }
        case 'contains':
          return s.includes(String(filter.value))
        default:
          return true
      }
    })
  }
  const q = query.trim().toLowerCase()
  if (q !== '') {
    rows = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(q))
  }
  // 外联筛选（filterBy 绑 input 的 id）：与内建快筛取交集
  const filterBy = String(p.filterBy ?? '')
  const extQ = filterBy !== '' ? readUi(ctx.uiState, filterBy).trim().toLowerCase() : ''
  if (extQ !== '') {
    rows = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(extQ))
  }
  // 候选表虚拟补列：存量 surface 未声明 riskLevel 时按行数据补一列（与图同源，可排序）
  if (
    columns.length > 0
    && rows.length > 0
    && Object.prototype.hasOwnProperty.call(rows[0], 'riskScore')
    && !columns.some((c) => String(c.field) === 'riskLevel')
  ) {
    columns = [...columns.slice(0, 3), { field: 'riskLevel', header: t('riskLevel') }, ...columns.slice(3)]
  }
  if (sort !== null) {
    const dir = sort.dir === 'desc' ? -1 : 1
    rows = [...rows].sort((a, b) => {
      const x = a[sort.field]
      const y = b[sort.field]
      if (typeof x === 'number' && typeof y === 'number') return (x - y) * dir
      return (fmtValue(x) < fmtValue(y) ? -1 : fmtValue(x) > fmtValue(y) ? 1 : 0) * dir
    })
  }

  const toggleSort = (field: string) => {
    if (sort !== null && sort.field === field) {
      setSort(sort.dir === 'asc' ? { field, dir: 'desc' } : null)
    } else {
      setSort({ field, dir: 'asc' })
    }
  }

  // 导出复制（report-export-compare S2.1）：取当前视图行（过筛选/排序后），零往返
  const copyTableText = async (fmt: 'md' | 'csv'): Promise<void> => {
    const csvCell = (v: string) => `"${v.replace(/"/g, '""').replace(/\r\n?|\n/g, ' ')}"`
    const mdCell = (v: string) =>
      v.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r\n?|\n/g, ' ')
    const heads = columns.map((c) => String(c.header ?? c.field))
    const body = rows.map((r) => columns.map((c) => {
      const v = r[String(c.field)]
      return fmtValue(String(c.field) === 'objectRef' && typeof v === 'string' ? friendlyObjectRef(v) : v)
    }))
    const text =
      fmt === 'md'
        ? [
            `| ${heads.map(mdCell).join(' | ')} |`,
            `| ${heads.map(() => '---').join(' | ')} |`,
            ...body.map((r) => `| ${r.map(mdCell).join(' | ')} |`),
          ].join('\n')
        : [heads.map(csvCell).join(','), ...body.map((r) => r.map(csvCell).join(','))].join('\n')
    const clip = (globalThis as { navigator?: { clipboard?: { writeText(s: string): Promise<void> } } }).navigator?.clipboard
    if (clip === undefined) throw new Error('clipboard unavailable')
    setCopied('')
    await clip.writeText(text)
  }

  return h(
    'div',
    null,
    p.export === true
      ? h(
          'div',
          { className: 'txri-bar' },
          h(
            'button',
            {
              type: 'button',
              onClick: () => {
                void copyTableText('md').then(() => setCopied('md')).catch(() => setCopied('err'))
              },
            },
            copied === 'md' ? t('exportDoneMd') : t('exportMd'),
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: () => {
                void copyTableText('csv').then(() => setCopied('csv')).catch(() => setCopied('err'))
              },
            },
            copied === 'csv' ? t('exportDoneCsv') : t('exportCsv'),
          ),
          copied === 'err' ? h('span', { className: 'txri-note' }, t('reportError')) : null,
        )
      : null,
    h(
      'div',
      { className: 'txri-bar' },
      h('input', {
        type: 'search',
        value: query,
        placeholder: `${t('filter')}…`,
        onChange: (e: { target: { value: string } }) => setQuery(e.target.value),
      }),
      h('span', { className: 'txri-note' }, t('sortHint')),
    ),
    rows.length === 0
      ? h('p', { className: 'txri-note' }, t('noCandidates'))
      : h(
          'table',
          null,
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              ...columns.map((c) => {
                const field = String(c.field)
                const mark =
                  sort !== null && sort.field === field ? (sort.dir === 'asc' ? ' ↑' : ' ↓') : ''
                return h(
                  'th',
                  { key: field },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'txri-thbtn',
                      onClick: () => toggleSort(field),
                    },
                    `${String(c.header ?? field)}${mark}`,
                  ),
                )
              }),
            ),
          ),
          h(
            'tbody',
            null,
            ...rows.map((r, i) =>
              h(
                'tr',
                { key: i },
                ...columns.map((c) =>
                  h(
                    'td',
                    {
                      key: String(c.field),
                      className: String(c.field) === 'objectRef'
                        ? 'txri-strong'
                        : String(c.field) === 'candidateId'
                          ? 'txri-note'
                          : `txri-mono${c.type === 'num' || c.type === 'bar' ? ' txri-num' : ''}`,
                    },
                    String(c.field) === 'hitRuleIds' && Array.isArray(r['hitRuleIds'])
                      ? h('span', {
                          title: (r['hitRuleIds'] as string[]).join(' / '),
                        }, (r['hitRuleIds'] as string[]).length > 0 ? (r['hitRuleIds'] as string[]).map(ruleNameOf).join('、') : '—')
                      : String(c.field) === 'riskLevel' && typeof r['riskLevel'] === 'string' && r['riskLevel'] !== ''
                      ? h('span', {
                          className: `tag ${r['riskLevel'] === t('gradeValHigh') || r['riskLevel'] === 'high'
                            ? 'err'
                            : r['riskLevel'] === t('gradeValMid') || r['riskLevel'] === 'medium'
                              ? 'warn'
                              : 'ok'}`,
                        }, String(r['riskLevel']))
                      : renderCell(String(c.field) === 'objectRef' && typeof r[String(c.field)] === 'string'
                        ? friendlyObjectRef(String(r[String(c.field)]))
                        : r[String(c.field)], c.type),
                  ),
                ),
              ),
            ),
          ),
        ),
    expandField === ''
      ? null
      : h(
          'div',
          null,
          ...rows.map((r, i) => {
            const rowKey = String(r.candidateId ?? i)
            const isOpen = open[rowKey] === true
            return h(
              'div',
              { key: `x${rowKey}` },
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => setOpen({ ...open, [rowKey]: !isOpen }),
                },
                `${isOpen ? t('collapse') : t('expand')} · ${fmtValue(r.candidateId ?? i)}`,
              ),
              isOpen
                ? h('div', { className: 'txri-exp' }, renderListBlock(listItems(r[expandField]), t))
                : null,
            )
          }),
        ),
  )
}

function renderNode(node: SurfaceNode, ctx: RenderCtx, key: string | number): ReactNode {
  const props = (node.props ?? {}) as Record<string, unknown>
  // 条件显隐（双源）：数据源 bind / UI 源 field；不满足整棵子树不渲染
  if (props.when !== undefined) {
    const w = (props.when ?? {}) as Record<string, unknown>
    const ptr = w.bind !== undefined ? bindPointer(w.bind) : undefined
    const pred: ReportWhen = {
      ...(w.bind !== undefined ? { bind: ptr ?? '/' } : {}),
      ...(w.field !== undefined ? { field: String(w.field) } : {}),
      op: String(w.op) as ReportWhen['op'],
      ...(w.value === undefined ? {} : { value: w.value as ReportWhen['value'] }),
    }
    const ok =
      w.bind !== undefined
        ? ptr !== null && evalWhen(ctx.report, pred, ctx.uiState)
        : w.field !== undefined && evalWhen(ctx.report, pred, ctx.uiState)
    if (!ok) return null
  }
  const children = Array.isArray(node.children) ? node.children : []
  switch (node.type) {
    case 'Card':
      return h(
        'div',
        { key, className: 'txri-card' },
        typeof props.title === 'string' ? h('h4', null, props.title) : null,
        ...children.map((c, i) => renderNode(c, ctx, i)),
      )
    case 'Row':
      return h('div', { key, className: 'txri-row' }, ...children.map((c, i) => renderNode(c, ctx, i)))
    case 'Column':
      return h('div', { key }, ...children.map((c, i) => renderNode(c, ctx, i)))
    case 'Stat':
      return h(
        'div',
        { key, className: 'txri-stat' },
        h('span', { className: 'k' }, String(props.label ?? '')),
        h('span', { className: 'v' }, renderBound(props, ctx)),
        props.spark !== undefined ? renderSpark(props.spark as Record<string, unknown>, ctx) : null,
      )
    case 'Text':
      return h(
        'p',
        { key, className: 'txri-note' },
        props.bind !== undefined ? renderBound(props, ctx) : String(props.text ?? ''),
      )
    case 'Table':
      return h('div', { key }, h(ReportTable, { node, ctx }))
    case 'Accordion': {
      return h(AccordionBox, { key, node, ctx })
    }
    case 'Button':
      return h(
        'button',
        {
          key,
          type: 'button',
          onClick: () => {
            if (props.action === 'navigate') ctx.navigate()
          },
        },
        String(props.label ?? ''),
      )
    case 'KeyValue':
      return h(
        'table',
        { key, className: 'txri-kv' },
        h(
          'tbody',
          null,
          ...(Array.isArray(props.pairs) ? props.pairs : []).map((pair, i) => {
            const pr = (pair ?? {}) as Record<string, unknown>
            return h(
              'tr',
              { key: i },
              h('td', { className: 'txri-note' }, String(pr.key ?? '')),
              h('td', { className: 'txri-mono' }, renderBound(pr, ctx)),
            )
          }),
        ),
      )
    case 'Badge':
      return h(
        'span',
        {
          key,
          className: `tag ${String(props.tone ?? '')}`,
          title: props.label !== undefined ? String(props.label) : undefined,
        },
        props.bind !== undefined ? renderBound(props, ctx) : String(props.label ?? ''),
      )
    case 'Callout':
      return h(
        'div',
        { key, className: `txri-callout txri-callout-${String(props.tone ?? 'info')}` },
        props.title !== undefined ? h('strong', null, String(props.title)) : null,
        h('div', null, props.bind !== undefined ? renderBound(props, ctx) : String(props.content ?? '')),
      )
    case 'Progress': {
      const resolved = resolveReportPointer(ctx.report, bindPointer(props.bind) ?? '/')
      const raw = typeof resolved === 'number' ? resolved : Number.NaN
      const valid = Number.isFinite(raw)
      const max = typeof props.max === 'number' && props.max > 0 ? props.max : 100
      const pct = valid ? Math.max(0, Math.min(100, (raw / max) * 100)) : 0
      return h(
        'div',
        { key, className: 'txri-stat' },
        props.label !== undefined ? h('span', { className: 'k' }, String(props.label)) : null,
        // 无候选 null 等不可数值化：只显 '—'，不画 0 水位（不得展示为 0 分低风险）
        !valid
          ? h('span', { className: 'v' }, '—')
          : props.display === 'ring'
            ? h(
                'svg',
                { viewBox: '0 0 36 36', width: 48, height: 48, 'aria-hidden': true },
                h('circle', { cx: 18, cy: 18, r: 15.9, fill: 'none', stroke: 'currentColor', strokeOpacity: 0.2, strokeWidth: 3 }),
                h('circle', {
                  cx: 18,
                  cy: 18,
                  r: 15.9,
                  fill: 'none',
                  stroke: 'currentColor',
                  strokeWidth: 3,
                  strokeDasharray: `${pct} 100`,
                  strokeLinecap: 'round',
                  transform: 'rotate(-90 18 18)',
                }),
              )
            : h('div', { className: 'txri-pbar' }, h('div', { className: 'txri-pfill', style: { width: `${pct}%` } })),
        valid ? h('span', { className: 'txri-note' }, fmtValue(raw)) : null,
      )
    }
    case 'Timeline': {
      const items = listItems(resolveReportPointer(ctx.report, bindPointer(props.bind) ?? '/'))
      const tf = typeof props.titleField === 'string' ? props.titleField : ''
      const df = typeof props.descField === 'string' ? props.descField : ''
      const timef = typeof props.timeField === 'string' ? props.timeField : ''
      return h(
        'div',
        { key, className: 'txri-timeline' },
        props.title !== undefined ? h('strong', null, String(props.title)) : null,
        h(
          'ul',
          null,
          ...items.map((it, i) => {
            const rec = it !== null && typeof it === 'object' ? (it as Record<string, unknown>) : null
            const time = rec !== null && timef !== '' ? fmtValue(rec[timef]) : ''
            const title = rec !== null && tf !== '' ? fmtValue(rec[tf]) : fmtValue(it)
            const desc = rec !== null && df !== '' ? fmtValue(rec[df]) : ''
            return h(
              'li',
              { key: i },
              time !== '' ? h('div', { className: 'txri-note txri-mono' }, time) : null,
              h('div', null, title),
              desc !== '' && desc !== '—' ? h('div', { className: 'txri-note' }, desc) : null,
            )
          }),
        ),
      )
    }
    case 'Tabs':
      return h(TabsBox, { key, node, ctx })
    case 'Chart':
      return h('div', { key }, h(ChartBox, { node, ctx }))
    case 'Input': {
      const id = String(props.id ?? '')
      return h(
        'div',
        { key, className: 'txri-stat' },
        props.label !== undefined ? h('span', { className: 'k' }, String(props.label)) : null,
        h('input', {
          type: 'search',
          value: readUi(ctx.uiState, id),
          placeholder: props.placeholder !== undefined ? String(props.placeholder) : undefined,
          onChange: (e: { target: { value: string } }) => ctx.setUi({ ...ctx.uiState, [id]: e.target.value }),
        }),
      )
    }
    case 'Select': {
      const id = String(props.id ?? '')
      const options = Array.isArray(props.options) ? (props.options as unknown[]).map((o) => String(o)) : []
      return h(
        'div',
        { key, className: 'txri-stat' },
        props.label !== undefined ? h('span', { className: 'k' }, String(props.label)) : null,
        h(
          'select',
          {
            value: readUi(ctx.uiState, id) !== '' ? readUi(ctx.uiState, id) : String(props.value ?? ''),
            onChange: (e: { target: { value: string } }) => ctx.setUi({ ...ctx.uiState, [id]: e.target.value }),
          },
          ...options.map((o, i) => h('option', { key: i, value: o }, o)),
        ),
      )
    }
    case 'Compare':
      return h(
        'div',
        { key },
        ctx.diff !== undefined
          ? h(CompareBox, { diff: ctx.diff, t: ctx.t })
          : h('p', { className: 'txri-note' }, '—'),
      )
    default:
      return h('p', { key, className: 'txri-err' }, `unknown component: ${String(node.type)}`)
  }
}

function ChartBox(props: { node: SurfaceNode; ctx: RenderCtx }): ReactNode {
  const { node, ctx } = props
  const t = ctx.t
  const p = (node.props ?? {}) as Record<string, unknown>
  const kind = String(p.kind ?? 'bars')
  const height = typeof p.height === 'number' ? p.height : 160
  const titleText = props.node.props?.title !== undefined ? h('strong', null, String(props.node.props.title)) : null
  const gradeNote = kind === 'bars' && p.mode !== 'grouped' ? h('p', { className: 'txri-note' }, t('chartGradeLegend')) : null
  const title = titleText !== null || gradeNote !== null ? h('div', null, titleText, gradeNote) : null
  const palette = Array.isArray(p.palette) ? (p.palette as unknown[]).filter((c): c is string => typeof c === 'string') : []
  const strokeOf = (i: number) => (palette.length > 0 ? palette[i % palette.length] : 'currentColor')
  const opacityOf = (i: number) => (palette.length > 0 ? 1 : [1, 0.72, 0.5, 0.34, 0.22, 0.14][i % 6])
  const rowsBind = bindPointer(p.rowsBind) ?? '/'
  const labelField = String(p.labelField ?? '')
  const emptyView = h('div', { className: 'txri-stat' }, title, h('span', { className: 'v' }, '—'))
  const legend = (labels: string[]) =>
    h(
      'div',
      { className: 'txri-note txri-row' },
      ...labels.map((label, i) =>
        h('span', { key: i, style: { color: strokeOf(i), opacity: opacityOf(i) } }, `■ ${label}`),
      ),
    )

  // 多系列折线（seriesField 分组；x 全局行序对齐；缺断断线）
  const seriesField = typeof p.seriesField === 'string' ? p.seriesField : ''
  if (kind === 'line' && seriesField !== '') {
    const series = projectChartSeries(ctx.report, rowsBind, seriesField, labelField, String(p.valueField ?? ''))
    const all = series.flatMap((s) => s.points)
    if (all.length === 0) return emptyView
    const maxIdx = Math.max(...all.map((pt) => pt.index), 1)
    const w = (maxIdx + 1) * 28
    const pad = 12
    const max = Math.max(...all.map((pt) => pt.value), 0)
    const min = Math.min(...all.map((pt) => pt.value), 0)
    const span = max - min || 1
    const x = (i: number) => (maxIdx === 0 ? w / 2 : pad + (i * (w - pad * 2)) / maxIdx)
    const y = (v: number) => height - pad - ((v - min) / span) * (height - pad * 2)
    return h(
      'div',
      { className: 'txri-chart' },
      title,
      legend(series.map((s) => s.label)),
      h(
        'svg',
        { viewBox: `0 0 ${w} ${height}`, width: '100%', height, role: 'img' },
        ...series.flatMap((s, si) =>
          s.segments.map((seg, gi) =>
            h('path', {
              key: `${si}-${gi}`,
              d: seg.map((pt, i) => `${i === 0 ? 'M' : 'L'}${x(pt.index).toFixed(1)},${y(pt.value).toFixed(1)}`).join(' '),
              fill: 'none',
              stroke: strokeOf(si),
              strokeWidth: 1.6,
              strokeLinejoin: 'round',
            }),
          ),
        ),
        ...series.flatMap((s, si) =>
          s.points.map((pt, i) =>
            h(
              'circle',
              { key: `${si}-${i}`, cx: x(pt.index).toFixed(1), cy: y(pt.value).toFixed(1), r: 2.4, fill: strokeOf(si) },
              h('title', null, `${s.label} · ${pt.label} · ${fmtValue(pt.value)}`),
            ),
          ),
        ),
      ),
    )
  }

  // 分组柱（同行多列）
  if (p.mode === 'grouped') {
    const valueFields = Array.isArray(p.valueFields) ? (p.valueFields as unknown[]).map((f) => String(f)) : []
    const rows = projectChartGroups(ctx.report, rowsBind, labelField, valueFields)
    const vals = rows.flatMap((r) => r.values).filter((v): v is number => v !== null)
    if (rows.length === 0 || vals.length === 0) return emptyView
    const max = Math.max(...vals, 0)
    const min = Math.min(...vals, 0)
    const span = max - min || 1
    const colW = chartColW(rows.map((r) => r.label), 28, 8)
    const w = Math.max(rows.length * colW, 120)
    const groupW = w / rows.length
    const barW = Math.min(16, (groupW - 8) / Math.max(valueFields.length, 1))
    return h(
      'div',
      { className: 'txri-chart' },
      title,
      legend(valueFields),
      h(
        'svg',
        { viewBox: `0 0 ${w} ${height}`, width: '100%', height, role: 'img' },
        ...rows.map((r, ri) =>
          h(
            'g',
            { key: ri },
            h('title', null, `${r.label} · ${r.values.map((v) => fmtValue(v)).join(' / ')}`),
            ...r.values.map((v, vi) =>
              v === null
                ? null
                : h('rect', {
                    key: vi,
                    x: ri * groupW + Math.max(0, (groupW - r.values.length * barW) / 2) + vi * barW,
                    y: height - 18 - Math.max(2, ((v - min) / span) * (height - 28)),
                    width: barW - 1,
                    height: Math.max(2, ((v - min) / span) * (height - 28)),
                    rx: 2,
                    fill: strokeOf(vi),
                    fillOpacity: opacityOf(vi),
                  }),
            ),
            h('text', {
              x: ri * groupW + groupW / 2,
              y: height - 5,
              'font-size': 9,
              fill: 'currentColor',
              'text-anchor': 'middle',
              opacity: 0.7,
            }, chartLabel(r.label)),
          ),
        ),
      ),
    )
  }

  // 堆叠柱（行内嵌套列表段）
  if (p.mode === 'stacked') {
    const sf = (p.stackFrom ?? {}) as Record<string, unknown>
    const rows = projectChartStacks(
      ctx.report,
      rowsBind,
      labelField,
      String(sf.listField ?? ''),
      String(sf.labelField ?? ''),
      String(sf.valueField ?? ''),
    )
    const totals = rows.map((r) => r.segments.reduce((s, x) => s + x.value, 0))
    const maxTotal = Math.max(...totals, 0)
    if (rows.length === 0) return emptyView
    const legendLabels = [...new Set(rows.flatMap((r) => r.segments.map((s) => s.label)))]
    const w = Math.max(rows.length * 36, 140)
    const barW = 22
    return h(
      'div',
      { className: 'txri-chart' },
      title,
      legend(legendLabels),
      h(
        'svg',
        { viewBox: `0 0 ${w} ${height}`, width: '100%', height, role: 'img' },
        ...rows.map((r, ri) => {
          const total = totals[ri]
          const scale = (height - 28) / (maxTotal || 1)
          let yBase = height - 18
          return h(
            'g',
            { key: ri },
            h('title', null, `${r.label} · ${r.segments.map((s) => `${s.label}:${fmtValue(s.value)}`).join(' / ')}`),
            ...r.segments.map((s, si) => {
              const hgt = Math.max(1, s.value * scale)
              yBase -= hgt
              return h('rect', {
                key: si,
                x: ri * (w / rows.length) + (w / rows.length - barW) / 2,
                y: yBase,
                width: barW,
                height: hgt,
                fill: strokeOf(legendLabels.indexOf(s.label)),
                fillOpacity: opacityOf(legendLabels.indexOf(s.label)),
              })
            }),
            h('text', {
              x: ri * (w / rows.length) + w / rows.length / 2,
              y: height - 5,
              'font-size': 9,
              fill: 'currentColor',
              'text-anchor': 'middle',
              opacity: 0.7,
            }, fmtValue(total)),
          )
        }),
      ),
    )
  }

  const { points, segments } = projectChartPoints(
    ctx.report,
    rowsBind,
    labelField,
    String(p.valueField ?? ''),
  )
  if (points.length === 0) {
    return emptyView
  }
  const max = Math.max(...points.map((pt) => pt.value), 0)
  const min = Math.min(...points.map((pt) => pt.value), 0)
  const span = max - min || 1

  if (kind === 'donut') {
    const total = points.reduce((s, pt) => s + Math.max(pt.value, 0), 0) || 1
    let offset = 0
    return h(
      'div',
      { className: 'txri-row' },
      title,
      h(
        'svg',
        { viewBox: '0 0 36 36', width: 96, height: 96, 'aria-hidden': true },
        ...points.map((pt, i) => {
          const seg = (Math.max(pt.value, 0) / total) * 100
          const el = h(
            'circle',
            {
              key: i,
              cx: 18,
              cy: 18,
              r: 15.9,
              fill: 'none',
              stroke: strokeOf(i),
              strokeOpacity: opacityOf(i),
              strokeWidth: 5,
              strokeDasharray: `${seg} ${100 - seg}`,
              strokeDashoffset: -offset,
              transform: 'rotate(-90 18 18)',
            },
            h('title', null, `${pt.label} · ${fmtValue(pt.value)}`),
          )
          offset += seg
          return el
        }),
      ),
      h(
        'ul',
        { className: 'txri-note' },
        ...points.map((pt, i) =>
          h('li', { key: i }, `${pt.label} · ${fmtValue(pt.value)}（${Math.round((Math.max(pt.value, 0) / total) * 100)}%）`),
        ),
      ),
    )
  }

  if (kind === 'line') {
    const w = Math.max(points.length * 28, 120)
    const pad = 18
    const x = (i: number) => (points.length === 1 ? w / 2 : pad + (i * (w - pad * 2)) / (points.length - 1))
    const y = (v: number) => height - pad - ((v - min) / span) * (height - pad * 2)
    // 断线分段：缺断点两侧不连线（不补 0）
    let idx = 0
    const paths = segments.map((seg) => {
      const d = seg
        .map((pt, j) => `${j === 0 ? 'M' : 'L'}${x(idx + j).toFixed(1)},${y(pt.value).toFixed(1)}`)
        .join(' ')
      idx += seg.length
      return d
    })
    return h(
      'div',
      { className: 'txri-chart' },
      title,
      h(
        'svg',
        { viewBox: `0 0 ${w} ${height}`, width: '100%', height, role: 'img' },
        ...paths.map((d, i) =>
          h('path', { key: i, d, fill: 'none', stroke: strokeOf(0), strokeWidth: 1.6, strokeLinejoin: 'round' }),
        ),
        ...points.map((pt, i) =>
          h(
            'circle',
            { key: i, cx: x(i).toFixed(1), cy: y(pt.value).toFixed(1), r: 2.6, fill: strokeOf(0) },
            h('title', null, `${pt.label} · ${fmtValue(pt.value)}`),
          ),
        ),
        h('text', { x: x(0).toFixed(1), y: (y(points[0].value) - 6).toFixed(1), 'font-size': 9, fill: 'currentColor' }, fmtValue(points[0].value)),
        points.length > 1
          ? h(
              'text',
              {
                x: x(points.length - 1).toFixed(1),
                y: (y(points[points.length - 1].value) - 6).toFixed(1),
                'font-size': 9,
                fill: 'currentColor',
                'text-anchor': 'end',
              },
              fmtValue(points[points.length - 1].value),
            )
          : null,
      ),
    )
  }

  // bars（vertical / horizontal）
  const horizontal = p.horizontal === true
  if (horizontal) {
    const hLabels = points.map((pt) => chartLabel(pt.label))
    const hMax = Math.max(0, ...hLabels.map((l) => chartTextW(l)))
    const labelArea = Math.max(116, Math.ceil(hMax + 10))
    const w = Math.max(300, labelArea + 184)
    const rowH = 22
    const h2 = Math.max(points.length * rowH, 60, height)
    const th = ctx.report.summary.reviewGate?.threshold
    const hasTh = th !== undefined && th !== null && Number.isFinite(th)
    const thX = hasTh ? labelArea + ((th - min) / span) * (w - labelArea - 48) : null
    const gradeOf = (v: number): string =>
      hasTh
        ? (v >= (th as number) ? t('chartGradeHigh') : v >= (th as number) * 0.6 ? t('chartGradeMid') : t('chartGradeLow'))
        : ''
    const colorOf = (v: number, i: number): string =>
      palette.length > 0
        ? strokeOf(i)
        : gradeOf(v) === t('chartGradeHigh') ? '#c92a2a'
          : gradeOf(v) === t('chartGradeMid') ? '#b25e09'
            : gradeOf(v) === t('chartGradeLow') ? '#0f8a55'
              : strokeOf(i)
    return h(
      'div',
      { className: 'txri-chart' },
      title,
      h(
        'svg',
        { viewBox: `0 0 ${w} ${h2}`, width: '100%', height: h2, role: 'img' },
        thX !== null
          ? h(
              'g',
              null,
              h('line', { x1: thX, y1: 0, x2: thX, y2: h2, stroke: '#b25e09', strokeWidth: 1, strokeDasharray: '4 3' }),
              h('text', {
                x: thX > w * 0.6 ? thX - 3 : thX + 3, y: 11, 'font-size': 8.5, fill: '#b25e09',
                'text-anchor': thX > w * 0.6 ? 'end' : 'start',
                style: { paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 2.5, strokeLinejoin: 'round' },
              }, t('chartThreshold').replace('{v}', fmtValue(th))),
            )
          : null,
        ...points.map((pt, i) =>
          h(
            'g',
            { key: i },
            h('title', null, `${pt.label} · ${fmtValue(pt.value)}`),
            h('text', { x: 0, y: i * rowH + 13, 'font-size': 9, fill: 'currentColor' }, hLabels[i]),
            h('rect', {
              x: labelArea,
              y: i * rowH + 4,
              width: Math.max(2, ((pt.value - min) / span) * (w - labelArea - 48)),
              height: 12,
              rx: 2,
              fill: colorOf(pt.value, i),
              fillOpacity: palette.length > 0 ? opacityOf(i) : 0.9,
            }),
            h('text', { x: w - 2, y: i * rowH + 13, 'font-size': 9, fill: 'currentColor', 'text-anchor': 'end' },
              `${fmtValue(pt.value)}${gradeOf(pt.value) !== '' ? ` ${gradeOf(pt.value)}` : ''}`),
          ),
        ),
      ),
    )
  }
  const colW = chartColW(points.map((pt) => pt.label), 28, 8)
  const w = Math.max(points.length * colW, 120)
  const barW = 16
  return h(
    'div',
    { className: 'txri-chart' },
    title,
    h(
      'svg',
      { viewBox: `0 0 ${w} ${height}`, width: '100%', height, role: 'img' },
      ...(() => {
        const threshold = ctx.report.summary.reviewGate?.threshold
        const thNode = threshold === undefined || threshold === null || !Number.isFinite(threshold)
          ? null
          : (() => {
              const thY = height - 18 - ((threshold - min) / span) * (height - 34)
              return h(
                'g',
                null,
                h('line', { x1: 0, y1: thY, x2: w, y2: thY, stroke: '#b25e09', strokeWidth: 1, strokeDasharray: '4 3' }),
                h('text', {
                  x: 2, y: Math.max(12, thY - 10), 'font-size': 8.5, fill: '#b25e09', 'text-anchor': 'start',
                  style: { paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 2.5, strokeLinejoin: 'round' },
                }, t('chartThreshold').replace('{v}', fmtValue(threshold))),
              )
            })()
        const gradeOf = (v: number): string =>
          threshold !== undefined && threshold !== null && Number.isFinite(threshold)
            ? (v >= threshold ? t('chartGradeHigh') : v >= threshold * 0.6 ? t('chartGradeMid') : t('chartGradeLow'))
            : ''
        const colorOf = (v: number, i: number): string =>
          palette.length > 0
            ? strokeOf(i)
            : gradeOf(v) === t('chartGradeHigh') ? '#c92a2a'
              : gradeOf(v) === t('chartGradeMid') ? '#b25e09'
                : gradeOf(v) === t('chartGradeLow') ? '#0f8a55'
                  : strokeOf(i)
        return [
          thNode,
          ...points.map((pt, i) => {
            const cx = (i + 0.5) * (w / points.length)
            const bh = Math.max(2, ((pt.value - min) / span) * (height - 34))
            return h(
              'g',
              { key: i },
              h('title', null, `${pt.label} · ${fmtValue(pt.value)} · ${gradeOf(pt.value)}`),
              h('rect', { x: cx - barW / 2, y: height - 18 - bh, width: barW, height: bh, rx: 2, fill: colorOf(pt.value, i), fillOpacity: palette.length > 0 ? 1 : 0.9 }),
              (() => {
                const barTop = height - 18 - bh
                const baseY = barTop - 4
                const label = `${fmtValue(pt.value)} ${gradeOf(pt.value)}`
                const halo = { paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 3, strokeLinejoin: 'round' }
                // 值标签贴近阈值线时移到柱右侧（同在柱顶高度、避开虚线穿字）；其余统一柱顶上方 4px
                const thYv = threshold !== undefined && threshold !== null && Number.isFinite(threshold)
                  ? height - 18 - ((threshold - min) / span) * (height - 34)
                  : null
                const near = thYv !== null && thYv > baseY - 12 && thYv < baseY + 2
                if (near) {
                  return h('text', {
                    x: cx + barW / 2 + 4, y: barTop + 2, 'font-size': 9, fill: 'currentColor', 'text-anchor': 'start',
                    style: halo,
                  }, label)
                }
                return h('text', {
                  x: cx, y: baseY, 'font-size': 9, fill: 'currentColor', 'text-anchor': 'middle',
                  style: halo,
                }, label)
              })(),
              h('text', { x: cx, y: height - 5, 'font-size': 9, fill: 'currentColor', 'text-anchor': 'middle', opacity: 0.7 }, chartLabel(pt.label)),
            )
          }),
        ]
      })(),
    ),
  )
}

function AccordionBox(props: { node: SurfaceNode; ctx: RenderCtx; key?: string | number }): ReactNode {
  const { node, ctx } = props
  const p = (node.props ?? {}) as Record<string, unknown>
  const [isOpen, setOpen] = useState(p.defaultExpanded === true)
  const items = listItems(resolveReportPointer(ctx.report, bindPointer(p.bind) ?? '/'))
  return h(
    'div',
    { className: 'txri-card' },
    h(
      'button',
      { type: 'button', onClick: () => setOpen(!isOpen) },
      `${isOpen ? ctx.t('collapse') : ctx.t('expand')} · ${String(p.title ?? '')}`,
    ),
    isOpen ? h('div', { className: 'txri-exp' }, renderListBlock(items, ctx.t)) : null,
  )
}

/** Tabs：本地切换（同 expand 族本地状态，事件集仍为筛选/展开/跳转）。 */
function TabsBox(props: { node: SurfaceNode; ctx: RenderCtx; key?: string | number }): ReactNode {
  const { node, ctx } = props
  const p = (node.props ?? {}) as Record<string, unknown>
  const tabs = Array.isArray(p.tabs) ? (p.tabs as Array<Record<string, unknown>>) : []
  const [sel, setSel] = useState(0)
  const current = tabs[Math.min(sel, Math.max(tabs.length - 1, 0))]
  const items =
    current !== undefined && Array.isArray(current.items) ? (current.items as SurfaceNode[]) : []
  return h(
    'div',
    { className: 'txri-tabs' },
    h(
      'div',
      { className: 'txri-bar' },
      ...tabs.map((t, i) =>
        h(
          'button',
          {
            key: i,
            type: 'button',
            className: i === sel ? 'txri-primary' : '',
            onClick: () => setSel(i),
          },
          String(t.label ?? ''),
        ),
      ),
    ),
    ...items.map((c, i) => renderNode(c, ctx, c.id ?? i)),
  )
}

function Tag(props: { text: string; tone?: 'ok' | 'warn' | 'err' }): ReactNode {
  return h('span', { className: `tag ${props.tone ?? ''}` }, props.text)
}

/** 对比面（report-export-compare S2.3）：结论句 + 评测指标 → 候选变化表 → 排除项变化。 */
function CompareBox(props: { diff: RunDiffView; t: T }): ReactNode {
  const { diff, t } = props
  const hl = diffHeadlineOf(diff)
  const signed = (v: number): string => `${v > 0 ? '+' : ''}${fmtValue(v)}`
  // 评测槽（数字链路透出）：steps/token/accuracy 两侧对照，缺如「—」不补 0
  // 准确率两义分列：无判定（accuracy=null）→「—」；已判定但全缺数（rate=null）→「全部缺数(N)」
  const evalPart = (f: RunDiffView['head']['evalA']): string => {
    const acc = f.accuracy === null
      ? '—'
      : f.accuracy.rate === null
        ? `${t('accAllMissing')}(${f.accuracy.cannotAnswer})`
        : `${(f.accuracy.rate * 100).toFixed(1)}% (${f.accuracy.satisfied}/${f.accuracy.answered})`
    return t('cmpEvalLine')
      .replace('{steps}', String(f.steps ?? '—'))
      .replace('{tokens}', String(f.tokens ?? '—'))
      .replace('{acc}', acc)
  }
  const evalEmpty =
    diff.head.evalA.steps === null && diff.head.evalA.tokens === null && diff.head.evalA.accuracy === null
    && diff.head.evalB.steps === null && diff.head.evalB.tokens === null && diff.head.evalB.accuracy === null
  const presenceText = (p: ReturnType<typeof diffCandidatePresence>): string =>
    p === 'both' ? t('cmpBoth') : p === 'onlyA' ? t('cmpOnlyA') : t('cmpOnlyB')
  const auditTag = (passed: boolean, side: 'A' | 'B'): ReactNode =>
    h(Tag, {
      text: side === 'A' ? (passed ? t('cmpAuditA') : t('cmpAuditAFail')) : (passed ? t('cmpAuditB') : t('cmpAuditBFail')),
      tone: passed ? 'ok' : 'err',
    })
  return h(
    'div',
    { className: 'txri-gov' },
    h(
      'div',
      { className: 'txri-bar' },
      h(
        'span',
        { className: 'txri-note' },
        `${t('cmpCompareLabel')}: A ${diff.head.runIdA}（${diff.head.packageA.name}@${diff.head.packageA.version}） → B ${diff.head.runIdB}（${diff.head.packageB.name}@${diff.head.packageB.version}）`,
      ),
      auditTag(diff.head.auditPassedA, 'A'),
      auditTag(diff.head.auditPassedB, 'B'),
      h(Tag, {
        text: diff.head.sameDataset ? t('cmpSameDataset') : t('cmpDifferentDataset'),
        tone: diff.head.sameDataset ? 'ok' : 'warn',
      }),
      h(Tag, { text: t('humanReview'), tone: 'warn' }),
    ),
    h(
      'div',
      { className: 'txri-cmp-summary', 'data-e2e': 'compare-summary' },
      h('p', { className: 'txri-cmp-lead', 'data-e2e': 'compare-conclusion' }, t('cmpCandidates')
        .replace('{a}', String(hl.candidatesA))
        .replace('{b}', String(hl.candidatesB))
        .replace('{both}', String(hl.both))
        .replace('{onlyA}', String(hl.onlyA))
        .replace('{onlyB}', String(hl.onlyB))),
      h('p', { className: 'txri-note' }, `${t('cmpRules').replace('{added}', String(hl.addedRules)).replace('{removed}', String(hl.removedRules))}`
        + ' · '
        + (hl.maxDelta === null
          ? t('cmpNoMaxDelta')
          : t('cmpMaxDelta').replace('{id}', hl.maxDelta.candidateId).replace('{delta}', signed(hl.maxDelta.delta)))),
    ),
    h('p', { className: 'txri-note', 'data-e2e': 'diff-eval' },
      evalEmpty ? t('cmpEvalEmpty') : `A：${evalPart(diff.head.evalA)} → B：${evalPart(diff.head.evalB)}`),
    diff.deltas.length === 0
      ? h('p', { className: 'txri-note' }, t('noCandidates'))
      : h(
          'table',
          null,
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              h('th', null, t('cmpCandidateCol')),
              h('th', null, t('cmpAScoreCol')),
              h('th', null, t('cmpBScoreCol')),
              h('th', null, t('cmpDeltaCol')),
              h('th', null, t('cmpStatusCol')),
              h('th', null, t('cmpRulesCol')),
              h('th', null, t('cmpEvidenceCol')),
            ),
          ),
          h(
            'tbody',
            null,
            ...diff.deltas.map((d) => {
              const presence = diffCandidatePresence(d)
              const ruleChanges = [
                ...d.hitRuleIdsAdded.map((r) => h('div', { key: `a-${r}`, className: 'txri-rule-added', title: r }, t('cmpRuleAddedChip').replace('{rule}', ruleNameOf(r)))),
                ...d.hitRuleIdsRemoved.map((r) => h('div', { key: `r-${r}`, className: 'txri-rule-removed', title: r }, t('cmpRuleRemovedChip').replace('{rule}', ruleNameOf(r)))),
              ]
              return h(
                'tr',
                { key: d.candidateId },
                h('td', { className: 'txri-mono' }, d.candidateId),
                h('td', { className: 'txri-num' }, d.riskScoreA === null ? t('cmpScoreMissing') : fmtValue(d.riskScoreA)),
                h('td', { className: 'txri-num' }, d.riskScoreB === null ? t('cmpScoreMissing') : fmtValue(d.riskScoreB)),
                h('td', { className: 'txri-num' }, d.riskScoreDelta === null ? '—' : signed(d.riskScoreDelta)),
                h('td', null, h(Tag, { text: presenceText(presence), tone: presence === 'both' ? 'ok' : 'warn' })),
                h('td', null, ruleChanges.length > 0 ? ruleChanges : h('span', { className: 'txri-note' }, t('cmpRuleNone'))),
                // 六证据态（断链④）：两侧证据链证据态对照（本地化；缺席侧 —，未标注显式）
                h('td', { className: 'txri-note' },
                  `A: ${evidenceStatesCell(t, d.evidenceStatesA)} → B: ${evidenceStatesCell(t, d.evidenceStatesB)}`),
              )
            }),
          ),
        ),
    diff.excludedAdded.length === 0 && diff.excludedRemoved.length === 0
      ? null
      : h(
          'div',
          { className: 'txri-note' },
          diff.excludedAdded.length > 0
            ? h('div', null, t('cmpExcludedAdded').replace('{items}', diff.excludedAdded.map((x) => `${x.candidateId}（${ruleNameOf(x.ruleId)}）`).join('、')))
            : null,
          diff.excludedRemoved.length > 0
            ? h('div', null, t('cmpExcludedRemoved').replace('{items}', diff.excludedRemoved.map((x) => `${x.candidateId}（${ruleNameOf(x.ruleId)}）`).join('、')))
            : null,
        ),
    !diff.head.auditPassedA || !diff.head.auditPassedB
      ? h('p', { className: 'txri-note', 'data-e2e': 'compare-audit-warn' }, t('cmpAuditWarnNote'))
      : null,
    h('p', { className: 'txri-note', 'data-e2e': 'compare-legend' }, t('cmpLegend')),
  )
}

/** 对比面板（工具面/报表页共用入口）。 */
export function ComparePanel(props: { diff: RunDiffView; t: T }): ReactNode {
  return h(
    reportBoundary(),
    { fallback: h('p', { className: 'txri-note' }, props.t('reportFallback')) },
    h(CompareBox, props),
  )
}

/** 错误边界 Props（懒定义类的公有形状）。 */
type BoundaryProps = { fallback: ReactNode; children?: ReactNode }

/**
 * 错误边界类懒定义：bundle 顶层先于 setReact 求值，直接 `class extends Component`
 * 会踩空基类把整个 IIFE 崩掉（__ModuleLoader__ 注册永不执行）——类推迟到首次使用。
 */
function makeReportBoundary() {
  return class ReportBoundary extends Component<BoundaryProps, { failed: boolean }> {
    state = { failed: false }
    static getDerivedStateFromError(): { failed: boolean } {
      return { failed: true }
    }
    render(): ReactNode {
      return this.state.failed ? this.props.fallback : (this.props.children ?? null)
    }
  }
}
let cachedReportBoundary: ReturnType<typeof makeReportBoundary> | null = null
function reportBoundary(): ReturnType<typeof makeReportBoundary> {
  if (cachedReportBoundary === null) cachedReportBoundary = makeReportBoundary()
  return cachedReportBoundary
}

/** 报表文字摘要（渲染失败回退面；spec chat-run-report S2.5/S2.7）。 */
export function reportTextSummary(report: RunReport, t: T): ReactNode {
  return h(
    'pre',
    { className: 'txri-mono' },
    [
      `${report.runRef.runId} · ${report.runRef.package.name}@${report.runRef.package.version}`
        + ` · ${t('candidates')} ${report.summary.candidateCount}`
        + ` · ${t('riskScore')} ${report.summary.maxRiskScore === null ? '—' : fmtNum(report.summary.maxRiskScore)}`,
      ...report.candidates.map(
        (c) => `- ${c.candidateId} ${fmtNum(c.riskScore)} [${c.hitRuleIds.join(',')}]`,
      ),
    ].join('\n'),
  )
}

/** 交互状态安全读（防原型链 id）；未注册 → ''。 */
function readUi(uiState: Readonly<Record<string, string>>, id: string): string {
  return Object.prototype.hasOwnProperty.call(uiState, id) ? uiState[id] : ''
}

/** 收集交互件初始态（select.value 预选、无 value 也注册空串；input 从空串起）。 */
function collectUiDefaults(node: SurfaceNode, acc: Record<string, string>): void {
  const props = (node.props ?? {}) as Record<string, unknown>
  if (typeof props.id === 'string' && !Object.prototype.hasOwnProperty.call(acc, props.id)) {
    if (node.type === 'Select') acc[props.id] = props.value !== undefined ? String(props.value) : ''
    if (node.type === 'Input') acc[props.id] = ''
  }
  const children = Array.isArray(node.children) ? node.children : []
  for (const c of children) collectUiDefaults(c, acc)
  const tabs = props.tabs
  if (Array.isArray(tabs)) {
    for (const t of tabs) {
      const items = t !== null && typeof t === 'object' ? (t as Record<string, unknown>).items : undefined
      if (Array.isArray(items)) for (const c of items as SurfaceNode[]) collectUiDefaults(c, acc)
    }
  }
}

export function ReportSurface(props: {
  surface: A2uiSurfaceMessage
  report: RunReport
  t: T
  navigate: () => void
  /** 对比上下文（surface 含 Compare 节点时注入；缺省该节点显 '—'）。 */
  diff?: RunDiffView
  /** 渲染失败回退面；缺省为报表文字摘要。 */
  fallback?: ReactNode
}): ReactNode {
  const [uiState, setUi] = useState<Record<string, string>>(() => {
    const acc: Record<string, string> = {}
    collectUiDefaults(props.surface.root, acc)
    return acc
  })
  const [lastSurface, setLastSurface] = useState(props.surface)
  if (lastSurface !== props.surface) {
    // 换 surface（报表页切页/换 run）：渲染期重置交互态（React 推荐的派生态调整）
    const acc: Record<string, string> = {}
    collectUiDefaults(props.surface.root, acc)
    setLastSurface(props.surface)
    setUi(acc)
  }
  const ctx: RenderCtx = {
    report: props.report,
    t: props.t,
    navigate: props.navigate,
    uiState,
    setUi,
    diff: props.diff,
  }
  const fallback = props.fallback ?? reportTextSummary(props.report, props.t)
  try {
    return h(reportBoundary(), { fallback }, renderNode(props.surface.root, ctx, 'root'))
  } catch (e) {
    return h('p', { className: 'txri-err' }, `render error: ${errText(e)}`)
  }
}

/** toolview：读 meta → wire 取数 → 渲染；失败回退工具文本。 */
export function createReportToolView(deps: {
  api: ReportApi
  t: T
  navigate: () => void
}): (props: ToolViewProps) => ReactNode {
  return function ReportToolView(props: ToolViewProps): ReactNode {
    const { phase, block } = props
    const t = deps.t
    if (phase !== 'result') return h('div', { className: 'txri-note' }, t('reportPending'))
    const fallback = h(
      'div',
      { className: 'txri-gov' },
      h('p', { className: 'txri-note' }, t('reportFallback')),
      h('pre', { className: 'txri-mono' }, fallbackText(block)),
    )
    if (block.isError === true) return fallback
    const meta = parseMeta(block.meta)
    if (meta === null) return fallback
    return h(ReportLoader, { meta, api: deps.api, t, navigate: deps.navigate, fallback })
  }
}

function ReportLoader(props: {
  meta: ReportMeta
  api: ReportApi
  t: T
  navigate: () => void
  fallback: ReactNode
}): ReactNode {
  const { meta, api, t, navigate, fallback } = props
  const [report, setReport] = useState<RunReport | null>(null)
  const [error, setError] = useState('')
  const [surface, setSurface] = useState<A2uiSurfaceMessage | null>(null)
  const [badSurface, setBadSurface] = useState(false)

  useEffect(() => {
    let live = true
    void (async () => {
      try {
        const out = unwrap<{ report: RunReport }>(await api.getRunReport({ runId: meta.runRef.runId }))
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
  }, [meta.runRef.runId])

  useEffect(() => {
    const v = validateReportSurface(meta.surface)
    if (v.ok) {
      setSurface(v.value)
      setBadSurface(false)
    } else {
      setSurface(buildDefaultReportSurface())
      setBadSurface(true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta.runRef.runId])

  if (error !== '') {
    return h('div', null, h('p', { className: 'txri-err' }, `${t('reportError')}: ${error}`), fallback)
  }
  if (report === null || surface === null) {
    return h('p', { className: 'txri-note' }, t('reportLoading'))
  }
  return h(
    'div',
    { className: 'txri-gov' },
    badSurface ? h('p', { className: 'txri-note' }, t('reportBadSurface')) : null,
    h(
      'p',
      { className: 'txri-note txri-mono' },
      `${report.runRef.runId} · ${report.runRef.package.name}@${report.runRef.package.version}`,
    ),
    h(ReportSurface, { surface, report, t, navigate, fallback }),
  )
}

/* ------------------------- 对比卡 toolview（report-export-compare） ------------------------- */

interface DiffMeta {
  runIdA: string
  runIdB: string
}

interface DiffApi {
  compareRuns(request: { runIdA: string; runIdB: string }): Promise<unknown>
}

function parseDiffMeta(meta: unknown): DiffMeta | null {
  if (meta === null || typeof meta !== 'object') return null
  const m = meta as Record<string, unknown>
  if (m.kind !== 'diff') return null
  if (typeof m.runIdA !== 'string' || typeof m.runIdB !== 'string') return null
  if (m.runIdA === '' || m.runIdB === '') return null
  return { runIdA: m.runIdA, runIdB: m.runIdB }
}

/** 对比卡 toolview：读 meta → wire compareRuns 受权取 diff → ComparePanel；失败回退文字。 */
export function createDiffToolView(deps: { api: DiffApi; t: T }): (props: ToolViewProps) => ReactNode {
  return function DiffToolView(props: ToolViewProps): ReactNode {
    const { phase, block } = props
    const t = deps.t
    if (phase !== 'result') return h('div', { className: 'txri-note' }, t('reportPending'))
    const fallback = h(
      'div',
      { className: 'txri-gov' },
      h('p', { className: 'txri-note' }, t('reportFallback')),
      h('pre', { className: 'txri-mono' }, fallbackText(block)),
    )
    if (block.isError === true) return fallback
    const meta = parseDiffMeta(block.meta)
    if (meta === null) return fallback
    return h(DiffLoader, { meta, api: deps.api, t, fallback })
  }
}

function DiffLoader(props: { meta: DiffMeta; api: DiffApi; t: T; fallback: ReactNode }): ReactNode {
  const { meta, api, t, fallback } = props
  const [diff, setDiff] = useState<RunDiffView | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    void (async () => {
      try {
        const out = unwrap<{ diff: Parameters<typeof diffViewOf>[0] }>(
          await api.compareRuns({ runIdA: meta.runIdA, runIdB: meta.runIdB }),
        )
        if (!live) return
        setDiff(diffViewOf(out.diff))
      } catch (e) {
        if (!live) return
        setError(errText(e))
      }
    })()
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta.runIdA, meta.runIdB])

  if (error !== '') {
    return h('div', null, h('p', { className: 'txri-err' }, `${t('reportError')}: ${error}`), fallback)
  }
  if (diff === null) return h('p', { className: 'txri-note' }, t('reportLoading'))
  return h(ComparePanel, { diff, t })
}
