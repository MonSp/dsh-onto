import { h } from './react'
import { fmtNum } from './helpers'
import type { FloatPanelHandlers } from './use-float-panel'
import { Button } from './ui'

/**
 * P1 批一 · 拆分步骤 3（笔记 §2.5）：画布状态板 JSX 迁出——sb-row 五行文案、
 * drift 三态（gateOk===false → t('drift')，红线）与「执行校验/派生」按钮逻辑原样保留。
 */
export function StatusBoard(props: {
  t: (k: string) => string
  quality: { score?: number; errors?: unknown[]; warnings?: unknown[] } | null
  gateOk: boolean | null
  errN: number
  draftCount: number
  needReviewN: number | null
  busy: string
  boardCollapsed: boolean
  onToggleCollapse: () => void
  onRunValidate: () => void
  onDerive: () => void
  handlers: FloatPanelHandlers
}) {
  const { t, quality, gateOk, errN, draftCount, needReviewN, busy, boardCollapsed } = props
  return h(
    'div',
    { className: `ogc-board${boardCollapsed ? ' collapsed' : ''}` },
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
      h('h4', null, t('statusBoard')),
      h(Button,
        {
          type: 'button',
          className: 'ogc-float-toggle',
          onPointerDown: (e: { stopPropagation?: () => void }) => e.stopPropagation?.(),
          onClick: (e: { stopPropagation?: () => void }) => {
            e.stopPropagation?.()
            props.onToggleCollapse()
          },
          title: boardCollapsed ? t('expand') : t('collapse'),
          'aria-label': boardCollapsed ? t('expand') : t('collapse'),
          'aria-expanded': !boardCollapsed,
        },
        boardCollapsed ? '+' : '−',
      ),
    ),
    boardCollapsed
      ? null
      : h(
          'div',
          { className: 'ogc-board-body' },
          h('div', { className: 'sb-row' },
            h('span', null, t('qualityScore')),
            h('b', { className: errN === 0 && quality ? 'ok' : 'warn' },
              quality && typeof quality.score === 'number' ? fmtNum(quality.score) : '—')),
          h('div', { className: 'sb-row' },
            h('span', null, t('validateErrors')),
            h('b', { className: errN === 0 ? 'ok' : 'err' }, String(errN))),
          h('div', { className: 'sb-row' },
            h('span', null, t('deriveGate')),
            h('b', { className: gateOk === true ? 'ok' : gateOk === false ? 'err' : '' },
              gateOk === true ? t('gateOk') : gateOk === false ? t('drift') : t('gateUnknown'))),
          h('div', { className: 'sb-row' },
            h('span', null, t('draftCount')),
            h('b', { className: draftCount > 0 ? 'warn' : 'ok' }, String(draftCount))),
          h('div', { className: 'sb-row' },
            h('span', null, t('needReviewRuns')),
            h('b', null, needReviewN === null ? '—' : String(needReviewN))),
          h(
            'div',
            { className: 'ogc-board-actions' },
            h(Button, { disabled: !!busy, onClick: () => props.onRunValidate() }, t('validateBtn')),
            h(Button, { disabled: !!busy, onClick: () => props.onDerive() }, t('deriveBtn')),
          ),
        ),
  )
}
