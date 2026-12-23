import { h, useState, useEffect, useRef } from '../react'
import type { ReactNode } from '../types'
import { fmtTime, shortId } from './helpers'
import { t } from './i18n'

/** 原生属性透传壳的类型（Button/Stat 薄壳把全量属性交给 createElement）。 */
type ButtonAttrs = import('react').ButtonHTMLAttributes<HTMLButtonElement>
type SpanAttrs = import('react').HTMLAttributes<HTMLSpanElement>
type InputAttrs = import('react').InputHTMLAttributes<HTMLInputElement>
type TextareaAttrs = import('react').TextareaHTMLAttributes<HTMLTextAreaElement>
type SelectAttrs = import('react').SelectHTMLAttributes<HTMLSelectElement>

/* ═══════════════════════════════════════════════════════════════════
 * className 口径（kit 统一；P1 批三）：
 *  - 缺省与空串 '' 同义 → 视为「未提供」；
 *  - 契约基类组件（Button 给出 kind / Stat / TimeCell / IdCell）：基类恒在，
 *    非空 className 原样追加为 `基类 额外类`；
 *  - 类名替换壳（Input / Textarea / Select / Radio、Button 缺省 kind）：缺省/'' →
 *    默认契约类（ow-in / ow-sel / ow-textarea；Radio 与无 kind Button 无默认类），
 *    非空 className 原样使用（替换默认类）。
 *  非空字符串一律原样保留，不裁剪、不改写。
 * ═══════════════════════════════════════════════════════════════════ */
const hasClass = (v: string | undefined): v is string => typeof v === 'string' && v !== ''
const withBase = (base: string, extra?: string): string => (hasClass(extra) ? `${base} ${extra}` : base)

/* ═══════════════════════════════════════════════════════════════════
 * 小组件
 * ═══════════════════════════════════════════════════════════════════ */

/**
 * P0 ⑤ 时间格：ISO → 相对/本地化显示；原值（ISO 原文）在 title 可查。
 */
export function TimeCell(props: { value?: string | null; className?: string }) {
  const raw = props.value
  const cls = withBase('ow-time', props.className)
  if (!raw) return h('span', { className: cls }, '—')
  const abs = (() => {
    const d = new Date(raw)
    if (Number.isNaN(d.getTime())) return raw
    const p = (n: number): string => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  })()
  return h('span', { className: cls, title: `${raw} · ${fmtTime(raw)}` }, abs)
}

/**
 * P0 ⑤ 长 ID/digest 格：截断显示（shortId）+ title 完整值 + 点击复制完整值。
 * 完整值不丢：title 可查、点击可复制。
 */
export function IdCell(props: { value?: string | null; head?: number; tail?: number; className?: string }) {
  const [copied, setCopied] = useState(false)
  const full = props.value ?? ''
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1200)
    return () => clearTimeout(timer)
  }, [copied])
  const copy = (): void => {
    if (!full) return
    // 复制成功才显示「已复制」：writeText resolve 才置位；不可用/失败回退 execCommand，
    // 仍失败则不显示成功态（title 完整值兜底始终保留）。
    const ok = (): void => setCopied(true)
    const fallback = (): void => {
      try {
        const ta = document.createElement('textarea')
        ta.value = full
        ta.setAttribute('readonly', '')
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const done = document.execCommand('copy')
        document.body.removeChild(ta)
        if (done) ok()
      } catch {
        /* 剪贴板不可用：不显示成功态，title 仍可查完整值 */
      }
    }
    try {
      const p = navigator.clipboard?.writeText(full)
      if (p && typeof p.then === 'function') p.then(ok, fallback)
      else fallback()
    } catch {
      fallback()
    }
  }
  const cls = withBase('ow-id', props.className)
  return h(
    'span',
    { className: cls, title: `${full}\n${t(copied ? 'idCopied' : 'idCopy')}`, onClick: copy },
    copied ? `✓ ${t('idCopied')}` : shortId(full, props.head ?? 10, props.tail ?? 6),
  )
}

export function Tag(props: { text: string; tone?: 'ok' | 'warn' | 'err' }) {
  const cls = props.tone ? `ow-tag ${props.tone}` : 'ow-tag'
  return h('span', { className: cls }, props.text)
}

export function Row(props: { label?: string; children?: ReactNode }) {
  return h(
    'div',
    { className: 'ow-row' },
    props.label ? h('span', { className: 'ow-label' }, props.label) : null,
    props.children,
  )
}

export function Card(props: { title?: string; children?: ReactNode }) {
  return h(
    'div',
    { className: 'ow-card' },
    props.title ? h('h3', { className: 'ow-h2' }, props.title) : null,
    props.children,
  )
}

/* ── 全局 toast 竖排栈：多面板同时报错不再叠在同一坐标 ────────────── */
let toastSeq = 0
const toastStack: number[] = []
const toastListeners = new Set<() => void>()

function notifyToastStack(): void {
  for (const fn of toastListeners) fn()
}

function pushToast(id: number): void {
  if (!toastStack.includes(id)) {
    toastStack.push(id)
    notifyToastStack()
  }
}

function removeToast(id: number): void {
  const i = toastStack.indexOf(id)
  if (i >= 0) {
    toastStack.splice(i, 1)
    notifyToastStack()
  }
}

function useToastStackIndex(id: number): number {
  const [idx, setIdx] = useState(() => toastStack.indexOf(id))
  useEffect(() => {
    const sync = () => setIdx(toastStack.indexOf(id))
    toastListeners.add(sync)
    sync()
    return () => {
      toastListeners.delete(sync)
    }
  }, [id])
  return idx
}

/**
 * 悬浮提示壳：fixed 右上角竖排堆叠、可点 × 关闭。
 * - text 变更（含清空后再来）→ 重新露出；
 * - 同文案重复 setError：父级须先 setError('') 再置新值（React 同值 bailout），
 *   本组件在 text 非空的每次挂载/变更 effect 里复位 hidden。
 */
function Toast(props: { text: string; kind: 'err' | 'ok'; role?: string }) {
  const idRef = useRef(0)
  if (idRef.current === 0) idRef.current = ++toastSeq
  const id = idRef.current
  const [hidden, setHidden] = useState(false)
  const text = props.text
  const idx = useToastStackIndex(id)

  useEffect(() => {
    setHidden(false)
  }, [text])

  useEffect(() => {
    if (text && !hidden) pushToast(id)
    else removeToast(id)
    return () => removeToast(id)
  }, [id, text, hidden])

  if (!text || hidden) return null
  // 估高 64 + 间隙 8：与 .ow-toast padding/两行文案大致匹配，避免完全重叠
  const top = 14 + Math.max(0, idx) * 72
  return h(
    'div',
    { className: `ow-toast ${props.kind}`, role: props.role, style: { top: `${top}px` } },
    h('span', { className: 'ow-toast-msg' }, text),
    h(
      'button',
      {
        type: 'button',
        className: 'ow-toast-x',
        'aria-label': 'close',
        onClick: () => setHidden(true),
      },
      '×',
    ),
  )
}

/** 统一错误悬浮提示：所有面板的错误一律走这里，可见不吞、可关闭。 */
export function ErrorBanner(props: { text: string }) {
  if (!props.text) return null
  // key=text：清空后再来同文案会卸载重挂，绕过「同值 bailout + hidden 残留」
  return h(Toast, { key: props.text, text: props.text, kind: 'err', role: 'alert' })
}

/** 统一成功/信息悬浮提示。 */
export function OkBanner(props: { text: string }) {
  if (!props.text) return null
  return h(Toast, { key: props.text, text: props.text, kind: 'ok' })
}

/** 统一加载态。 */
export function Loading(props: { text: string }) {
  if (!props.text) return null
  return h('span', { className: 'ow-loading' }, props.text)
}

/** 表单行：label + 控件。 */
export function Field(props: { label: string; children?: ReactNode }) {
  return h(
    'div',
    { className: 'ow-row' },
    h('label', null, props.label),
    props.children,
  )
}

/** 场景 pipeline 只读可视化：步骤列表展示 stepType/order/skillRefs。 */
export function PipelineView(props: {
  steps: Array<{ stepId?: string; stepType?: string; order?: string; skillRefs?: string[]; label?: string }>
  emptyText: string
}) {
  const steps = props.steps ?? []
  if (steps.length === 0) return h('p', { className: 'ow-note' }, props.emptyText)
  return h(
    'ol',
    { className: 'ow-pipe' },
    ...steps.map((s, i) =>
      h(
        'li',
        { key: s.stepId ?? i },
        h('span', { className: 'ow-mono' }, `${s.stepId ?? `s${i + 1}`}`),
        h(Tag, { text: s.stepType ?? '?' }),
        s.order ? h(Tag, { text: s.order, tone: 'warn' }) : null,
        ...(s.skillRefs ?? []).map((r) => h(Tag, { key: r, text: r, tone: 'ok' })),
        s.label ? h('span', { className: 'ow-note' }, s.label) : null,
      ),
    ),
  )
}

/* ═══════════════════════════════════════════════════════════════════
 * B1 组件层（P1 批一；笔记 §3 落位表）——纯 h()，React 走 react.ts factory 注入。
 * 纪律：类名沿用 ow-*（E2E 契约锚 select.ow-sel / ow-textarea / ow-btn 不变）、
 * data-e2e 透传、accessible name 不得变；Button/Field/Table 大规模调用点替换
 * 按笔记排期在后两步，本批交付组件面 + ConfirmDialog 七处全量接线。
 * ═══════════════════════════════════════════════════════════════════ */

/** Button：h('button') 组件化薄壳（B1 调用点替换）。
 *  - kind 给出 → kit 生成 ow-btn 类（default/primary/ghost/danger/icon），
 *    额外类经 className 追加（如 ogc-drawer-trigger）——ow-btn 字面收敛进 kit；
 *  - kind 缺省 → className 原样透传（非 ow-btn 类按钮：层轨 lb/浮层把手等）；
 *  - 其余属性（style/title/type/disabled/onClick/data-e2e、aria 属性、指针事件等）
 *    全量透传——类名/属性/accessible name 契约零变化。 */
export function Button(props: {
  kind?: 'default' | 'primary' | 'ghost' | 'danger' | 'icon'
  className?: string
  children?: ReactNode
  [key: string]: unknown
}) {
  const { kind, className, children } = props
  const rest: Record<string, unknown> = { ...props }
  delete rest.kind
  delete rest.className
  delete rest.children
  const base =
    kind === undefined ? null
    : kind === 'default' ? 'ow-btn'
    : kind === 'icon' ? 'ow-btn ow-btn-icon'
    : `ow-btn ${kind}`
  const cls =
    base === null
      ? (hasClass(className) ? className : undefined)
      : withBase(base, className)
  const btnProps = (cls === undefined ? rest : { ...rest, className: cls }) as unknown as ButtonAttrs
  return h('button', btnProps, children)
}

/** Badge：认证/口径徽章（文案原样透传——J7 认证三态断言依赖）。 */
export function Badge(props: { text: string; tone?: 'ok' | 'warn' | 'err' | 'info'; title?: string }) {
  const cls = props.tone ? `ow-tag ${props.tone}` : 'ow-tag'
  return h('span', { className: cls, title: props.title }, props.text)
}

/** Field 系（透传壳，审查 minor）：原生 attrs——name/type/onKeyDown/style/autoFocus/
 * placeholder/disabled/value/checked/原生 onChange 等——全量透传，与笔记 §3.2
 * 「透传原生 attrs」对齐（下一批 61 处替换的前置）；className 缺省生成契约锚类
 * ow-in / ow-sel / ow-textarea，给定则原样（source.ts 带内联 style 的下拉为关键用例）。 */
export function Input(props: { className?: string; [key: string]: unknown }) {
  const { className, ...rest } = props
  const cls = hasClass(className) ? className : 'ow-in'
  return h('input', { ...rest, className: cls } as unknown as InputAttrs)
}

export function Textarea(props: { className?: string; [key: string]: unknown }) {
  const { className, ...rest } = props
  const cls = hasClass(className) ? className : 'ow-textarea'
  return h('textarea', { ...rest, className: cls } as unknown as TextareaAttrs)
}

export function Select(props: { className?: string; children?: ReactNode; [key: string]: unknown }) {
  const { className, children, ...rest } = props
  const cls = hasClass(className) ? className : 'ow-sel'
  return h('select', { ...rest, className: cls } as unknown as SelectAttrs, children)
}

/** Radio：type:'radio' 单选透传壳（关键用例：run 两轮对比
 * `input[name="onto-run-a"/"onto-run-b"]`——name/checked/原生 onChange 原样产出）。 */
export function Radio(props: { className?: string; [key: string]: unknown }) {
  const { className, ...rest } = props
  const radioProps = { ...rest, type: 'radio' } as unknown as InputAttrs
  if (hasClass(className)) radioProps.className = className
  return h('input', radioProps)
}

export function Checkbox(props: { checked?: boolean; onChange?: (v: boolean) => void; title?: string }) {
  return h('input', {
    type: 'checkbox',
    checked: props.checked ?? false,
    title: props.title,
    onChange: (e: { target: { checked: boolean } }) => props.onChange?.(e.target.checked),
  })
}

/**
 * Table 列定义（P1 批三 扩展）：
 *  - key：缺省单元格取 row[key]（String(row[key] ?? '—')，既有语义不变）；
 *  - label：表头文案；
 *  - className：列级 td 类名（如 'ow-mono'；缺省/'' 不写 className）；
 *  - renderer：单元格渲染器——给定时整格内容由它返回（ReactNode，可为多子节点数组/
 *    组件控件，元素须自带 key）；不再套用缺省 '—' 兜底，空值处理由调用方负责。
 */
export type TableColumn = {
  key: string
  label: string
  className?: string
  renderer?: (row: Record<string, unknown>, i: number) => ReactNode
}

/**
 * Table：列定义 + 空态内置（空表头不裸奔，笔记 §3.2 空态口径）。
 *  - columns → thead；rows 非空 → 每格 renderer(row, i) 或 String(row[key] ?? '—')；
 *  - rows 为空 → 空态行 td[colSpan=columns.length]（文案 empty ?? '—'）；
 *    emptyRow: false 时不插空态行（裸空 tbody——旧手搭表无兜底的等价通道）；
 *  - children 非空 → 手动行通道（tbody 内由调用方给 tr；不套空态）；
 *  - rowKey 缺省以行下标为 key；根类固定 ow-table。
 */
export function Table(props: {
  columns: TableColumn[]
  rows?: Array<Record<string, unknown>>
  rowKey?: (row: Record<string, unknown>, i: number) => string
  empty?: ReactNode
  emptyRow?: boolean
  children?: ReactNode
}) {
  const rows = props.rows ?? []
  const head = h('thead', null, h('tr', null, ...props.columns.map((c) => h('th', { key: c.key }, c.label))))
  if (props.children) return h('table', { className: 'ow-table' }, head, h('tbody', null, props.children))
  if (rows.length === 0) {
    if (props.emptyRow === false) return h('table', { className: 'ow-table' }, head, h('tbody', null))
    return h('table', { className: 'ow-table' }, head, h('tbody', null,
      h('tr', null, h('td', { colSpan: props.columns.length }, props.empty ?? '—'))))
  }
  return h(
    'table',
    { className: 'ow-table' },
    head,
    h('tbody', null, ...rows.map((r, i) =>
      h('tr', { key: props.rowKey ? props.rowKey(r, i) : i },
        ...props.columns.map((c) => {
          const cell = c.renderer ? c.renderer(r, i) : String(r[c.key] ?? '—')
          const tdProps: Record<string, unknown> = { key: c.key }
          if (hasClass(c.className)) tdProps['className'] = c.className
          return h('td', tdProps, cell)
        })))),
  )
}

/** EmptyState：空态收口渲染入口（四步引导属 P2）。 */
export function EmptyState(props: { text: string; action?: ReactNode }) {
  return h('div', { className: 'ow-empty' }, h('span', null, props.text), props.action ?? null)
}

/** InlineAlert：持久问题用 Inline（与瞬时回执 Toast 分工）。 */
export function InlineAlert(props: { tone?: 'info' | 'warn' | 'err'; children?: ReactNode }) {
  return h(
    'div',
    { className: `ow-alert ow-alert-${props.tone ?? 'info'}`, role: props.tone === 'err' ? 'alert' : undefined },
    props.children,
  )
}

/** Stat：ow-stat 指标胶囊的组件化薄壳（默认类名由 kit 生成；tone 为可选语义色，
 * 其余属性（title/style/children…）全量透传——契约零变化）。 */
export function Stat(props: { tone?: 'ok' | 'warn' | 'err'; className?: string; [key: string]: unknown }) {
  const { tone, className, children, ...rest } = props
  // 契约基类 ow-stat 恒在；tone 与额外 className 均可叠加（原实现在 tone 给出时吞掉 className）
  const cls = withBase(tone ? `ow-stat ${tone}` : 'ow-stat', className)
  const spanProps = { ...rest, className: cls } as unknown as SpanAttrs
  return h('span', spanProps, children as ReactNode)
}

/** Tabs：面板内页签（批一交付不接线——rail IA 属 P2 C1）。 */
export function Tabs(props: {
  items: Array<{ key: string; label: string; badge?: string }>
  value: string
  onChange: (k: string) => void
}) {
  return h(
    'div',
    { className: 'ow-tabs' },
    ...props.items.map((it) =>
      h(
        'button',
        {
          key: it.key,
          type: 'button',
          className: props.value === it.key ? 'ow-tab on' : 'ow-tab',
          onClick: () => props.onChange(it.key),
        },
        it.label,
        it.badge ? h('span', { className: 'ow-tag info', style: { marginLeft: 6 } }, it.badge) : null,
      )),
  )
}

/** Steps：横向步骤条（对应 ogc-step-bar 形态；批一交付不接线）。 */
export function Steps(props: {
  steps: Array<{ key: string; label: string; state?: 'done' | 'current' | 'todo' }>
  current: number
}) {
  return h(
    'div',
    { className: 'ow-steps' },
    ...props.steps.map((s, i) =>
      h(
        'span',
        {
          key: s.key,
          className: `ow-step${i === props.current ? ' on' : ''}${(s.state ?? (i < props.current ? 'done' : 'todo')) === 'done' ? ' done' : ''}`,
        },
        s.label,
      )),
  )
}

/** Drawer：窄屏抽屉（P1 ④ 交付；side=right/bottom，遮罩点击关闭）。 */
export function Drawer(props: {
  open: boolean
  onClose: () => void
  title?: string
  side?: 'right' | 'bottom'
  children?: ReactNode
}) {
  if (!props.open) return null
  return h(
    'div',
    { className: 'ow-drawer-mask', onClick: () => props.onClose() },
    h(
      'div',
      {
        className: `ow-drawer ow-drawer-${props.side ?? 'right'}`,
        role: 'dialog',
        'aria-label': props.title,
        onClick: (e: { stopPropagation: () => void }) => e.stopPropagation(),
      },
      h(
        'div',
        { className: 'ow-drawer-head' },
        h('b', null, props.title ?? ''),
        h('button', { type: 'button', className: 'ow-btn ghost', onClick: () => props.onClose() }, t('cancel')),
      ),
      h('div', { className: 'ow-drawer-body' }, props.children),
    ),
  )
}

/**
 * ConfirmDialog：替换 window.confirm（笔记 §3.2 七处），保留异步语义。
 * DOM 覆盖层实现（无 react-dom portal；classic-script 纪律），文案走 i18n t()；
 * Esc/遮罩点击 = 取消；重入时旧确认按取消收口。
 */
export type ConfirmOptions = {
  title?: string
  message: string
  confirmText?: string
  cancelText?: string
  danger?: boolean
}
let activeConfirmClose: ((v: boolean) => void) | null = null

export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    activeConfirmClose?.(false)
    const mask = document.createElement('div')
    mask.className = 'ow-confirm-mask'
    const box = document.createElement('div')
    box.className = `ow-confirm${opts.danger ? ' danger' : ''}`
    box.setAttribute('role', 'alertdialog')
    box.setAttribute('aria-modal', 'true')
    if (opts.title) {
      const title = document.createElement('b')
      title.className = 'ow-confirm-title'
      title.textContent = opts.title
      box.append(title)
    }
    const msg = document.createElement('div')
    msg.className = 'ow-confirm-msg'
    msg.textContent = opts.message
    const row = document.createElement('div')
    row.className = 'ow-confirm-actions'
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'ow-btn ghost'
    cancel.textContent = opts.cancelText ?? t('cancel')
    const ok = document.createElement('button')
    ok.type = 'button'
    ok.className = opts.danger ? 'ow-btn danger' : 'ow-btn primary'
    ok.textContent = opts.confirmText ?? t('confirmOk')
    row.append(cancel, ok)
    box.append(msg, row)
    mask.append(box)
    document.body.append(mask)

    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close(false)
      else if (e.key === 'Tab') {
        // 简易 focus trap（审查 minor 顺手项，非阻塞）：焦点只在 取消/确认 两钮间循环
        e.preventDefault()
        const next = document.activeElement === ok ? cancel : ok
        next.focus()
      }
    }
    const close = (v: boolean): void => {
      document.removeEventListener('keydown', onKey)
      mask.remove()
      activeConfirmClose = null
      resolve(v)
    }
    activeConfirmClose = close
    cancel.onclick = () => close(false)
    ok.onclick = () => close(true)
    mask.onclick = (e: MouseEvent) => {
      if (e.target === mask) close(false)
    }
    document.addEventListener('keydown', onKey)
    // 审查 minor：danger 弹窗默认焦点落取消钮——删元素/签发/回滚开盖即聚焦红钮有误触风险
    const initialFocus = opts.danger ? cancel : ok
    initialFocus.focus()
  })
}

/** 命名空间形态（笔记签名）：ConfirmDialog.confirm(...)。 */
export const ConfirmDialog = { confirm: confirmDialog }

/* ═══════════════════════════════════════════════════════════════════
 * 包管理
 * ═══════════════════════════════════════════════════════════════════ */
