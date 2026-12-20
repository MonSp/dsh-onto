import type { RemoteResult } from '../types'
import { t } from './i18n'

export function pkgStatusLabel(t: (k: string) => string, status: string): string {
  if (status === 'DRAFT') return `${t('statusDraft')}（DRAFT）`
  if (status === 'IN_REVIEW') return `${t('statusInReview')}（IN_REVIEW）`
  if (status === 'ISSUED') return `${t('statusIssued')}（ISSUED）`
  return status
}

export function errText(e: unknown): string {
  if (e && typeof e === 'object' && 'message' in e && typeof (e as { message: unknown }).message === 'string') {
    return (e as { message: string }).message
  }
  if (typeof e === 'string') return e
  try {
    return JSON.stringify(e)
  } catch {
    return String(e)
  }
}

export function unwrap<T>(result: unknown): T {
  if (result && typeof result === 'object' && 'ok' in (result as Record<string, unknown>)) {
    const r = result as RemoteResult<T>
    if (r.ok) return r.value
    throw new Error(errText(r.error))
  }
  return result as T
}

export function fmt(n: number | undefined, digits = 3): string {
  return typeof n === 'number' ? n.toFixed(digits) : '—'
}

/* ═══════════════════════════════════════════════════════════════════
 * P0 ⑤ 展示格式化：浮点 / 时间 / 长 ID——后端数据形状不上墙。
 * 约定：格式化只影响展示层；原值一律经 title/复制可达（见 ui.ts TimeCell/IdCell）。
 * ═══════════════════════════════════════════════════════════════════ */

/**
 * 浮点按量纲取 2–3 位，杜绝 0.36800000000000005 类裸显。
 * 整数原样；|n|<1 取 3 位（风险分/覆盖率量纲），其余取 2 位；非有限值显式「—」。
 * 极小值（0<|n|<0.001）：默认走有效位显示（toPrecision(2)），不显 0.000；
 * 调用方显式传 digits（threshold/权重类）时按调用方精度走，不走极小值分支。
 */
export function fmtNum(n: number | null | undefined, digits?: number): string {
  if (n === null || n === undefined || typeof n !== 'number' || !Number.isFinite(n)) return '—'
  if (Number.isInteger(n)) return String(n)
  if (digits !== undefined) return n.toFixed(digits)
  if (n !== 0 && Math.abs(n) < 0.001) return n.toPrecision(2)
  return n.toFixed(Math.abs(n) < 1 ? 3 : 2)
}

/**
 * ISO 时间 → 本地相对/绝对显示（原值经 TimeCell 的 title 可查）。
 * 解析失败原样回显不装懂；<1 分钟「刚刚」，<60 分钟/<24 小时/<30 天用相对词，
 * 更早用本地化绝对时间（toLocaleString 由浏览器 locale 决定）。
 */
export function fmtTime(iso: string | null | undefined): string {
  if (!iso || typeof iso !== 'string') return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const diff = Date.now() - d.getTime()
  const abs = Math.abs(diff)
  if (abs < 60_000) return t('timeJustNow')
  if (diff > 0) {
    if (abs < 3_600_000) return `${Math.floor(abs / 60_000)} ${t('timeAgoMin')}`
    if (abs < 86_400_000) return `${Math.floor(abs / 3_600_000)} ${t('timeAgoHour')}`
    if (abs < 2_592_000_000) return `${Math.floor(abs / 86_400_000)} ${t('timeAgoDay')}`
  }
  return d.toLocaleString()
}

/**
 * 长 ID / digest 截断显示（头尾保留可辨识片段）；完整值经 IdCell 的 title/点击复制可达。
 * tail<=0 时只保留头部（sha256 类定长摘要口径）。
 */
export function shortId(v: string | null | undefined, head = 10, tail = 6): string {
  if (v === null || v === undefined || v === '') return '—'
  if (v.length <= head + tail + 1) return v
  if (tail <= 0) return `${v.slice(0, head)}…`
  return `${v.slice(0, head)}…${v.slice(-tail)}`
}

/* ═══════════════════════════════════════════════════════════════════
 * 包选中共享态：主区工作台与右栏图谱同一来源（conversational-modeling P1 修正）
 * ═══════════════════════════════════════════════════════════════════ */

export interface SelectedPkg {
  name: string
  version: string
  /** 右栏图谱自动首开选中（非用户手动）：上下文条以「自动首开」标注；任何手动选择写入不带该字段的对象即清除。 */
  auto?: true
}

export const selectedStore = {
  value: null as SelectedPkg | null,
  listeners: new Set<() => void>(),
  get(): SelectedPkg | null {
    return this.value
  },
  set(next: SelectedPkg | null): void {
    this.value = next
    for (const fn of [...this.listeners]) fn()
  },
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  },
}
