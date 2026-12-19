import { h } from './react'
import type { FloatPanelHandlers } from './use-float-panel'
import { Button, Stat } from './ui'

/**
 * P1 批一 · 拆分步骤 9b（笔记 §2.5）：派生浮层（把手/折叠/关闭 + 层计数 + 派生事件
 * 卡片）JSX 迁出；drift 相关门禁展示不在本浮层（状态板承载），文案与按钮原样。
 */
export function DerivedPanel(props: {
  t: (k: string) => string
  open: boolean
  collapsed: boolean
  onToggleCollapse: () => void
  onClose: () => void
  handlers: FloatPanelHandlers
  style: { left?: number; top?: number; right?: string; bottom?: string } | undefined
  layerCounts: { O1: number; O2: number; O3: number }
  derivedRuns: Array<Record<string, unknown>>
  runHitN: number
}) {
  const { t, open, collapsed, layerCounts, derivedRuns, runHitN } = props
  return h(
    'div',
    {
      className: `ogc-derived${open ? ' on' : ''}${collapsed ? ' collapsed' : ''}`,
      'data-panel': 'derived',
      style: props.style,
    },
    h(
      'div',
      {
        className: 'ogc-float-handle',
        onPointerDown: props.handlers.onPanelHandleDown,
        onPointerMove: props.handlers.onPanelHandleMove,
        onPointerUp: props.handlers.onPanelHandleUp,
        onPointerCancel: props.handlers.onPanelHandleUp,
        onDoubleClick: props.handlers.onPanelHandleDoubleClick,
        title: t('floatDragHint'),
      },
      h('h4', null, t('derivedView')),
      h(
        'span',
        { className: 'ogc-float-btns' },
        h(Button,
          {
            type: 'button',
            className: 'ogc-float-toggle',
            onPointerDown: (e: { stopPropagation?: () => void }) => e.stopPropagation?.(),
            onClick: (e: { stopPropagation?: () => void }) => {
              e.stopPropagation?.()
              props.onToggleCollapse()
            },
            title: collapsed ? t('expand') : t('collapse'),
            'aria-label': collapsed ? t('expand') : t('collapse'),
            'aria-expanded': !collapsed,
          },
          collapsed ? '+' : '−',
        ),
        h(Button,
          {
            type: 'button',
            className: 'ogc-float-toggle',
            onPointerDown: (e: { stopPropagation?: () => void }) => e.stopPropagation?.(),
            onClick: (e: { stopPropagation?: () => void }) => {
              e.stopPropagation?.()
              props.onClose()
            },
            title: t('close'),
            'aria-label': t('close'),
          },
          '×',
        ),
      ),
    ),
    collapsed
      ? null
      : h(
          'div',
          { className: 'ogc-derived-body' },
          h('p', { className: 'note' }, t('derivedHint')),
          h(
            'div',
            { className: 'ow-row' },
            h(Stat, {}, `${t('modelLayers')} O1 ${layerCounts.O1} · O2 ${layerCounts.O2} · O3 ${layerCounts.O3}`),
            h(Stat, {}, `${t('derivedEvents')}: ${derivedRuns.length}`),
            h(Stat, {}, `run-hit ${runHitN}`),
          ),
          derivedRuns.length === 0
            ? h('p', { className: 'ow-note' }, t('derivedEmpty'))
            : h(
                'div',
                { className: 'ow-row', style: { alignItems: 'flex-start' } },
                ...derivedRuns.map((r, i) =>
                  h(
                    Stat,
                    {
                      key: i,
                      style: { flexDirection: 'column', alignItems: 'flex-start', gap: 2, maxWidth: 240 },
                    },
                    h('b', { className: 'ow-mono', style: { fontSize: 'var(--dsw-font-size-xs, 12px)' } }, String(r['runId'] ?? '—')),
                    h('span', { className: 'ow-note' },
                      `${String(r['scenarioId'] ?? r['scenario'] ?? '')} · ${String(r['auditPassed'] ?? r['passed'] ?? '')}`),
                  ),
                ),
              ),
        ),
  )
}
