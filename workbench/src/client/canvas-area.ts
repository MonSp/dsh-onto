import { h } from './react'
import { GraphCanvas, OG_EDGE } from './graph'
import type { OgGraph } from './graph'
import type { ScStep } from './use-play'
import { C, PALETTE } from '../ui-kit/tokens'
import { Button } from './ui'

/**
 * P1 批一 · 拆分步骤 8（笔记 §2.5）：画布区 JSX 迁出——scenario-chain 步骤条、
 * GraphCanvas 包装、O1/O2/O3 图例与边类图例原样；GraphCanvas 全部 props 经 canvas
 * 整包透传（回调仍由主壳构造，行为零变化）。
 */
export function CanvasArea(props: {
  t: (k: string) => string
  /** graph 为 null → loading 空态（原 ternary 分支原样）。 */
  loading: boolean
  pipeline: ScStep[]
  playIndex: number
  focusScenario: string | null
  edgeKinds: string[]
  edgeKindFilter: string | null
  setEdgeKindFilter: (v: string | null) => void
  canvas: Parameters<typeof GraphCanvas>[0] & { graph: OgGraph }
}) {
  const { t, pipeline, playIndex, focusScenario, edgeKinds, edgeKindFilter } = props
  return h(
    'div',
    { className: 'ogc-canvas-area' },
    props.loading
      ? h('p', { className: 'ow-note', style: { padding: 24 } }, t('loading'))
      : h(
          'div',
          { className: 'ogc-box', style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, border: 'none' } },
          focusScenario && pipeline.length > 0
            ? h(
                'div',
                {
                  className: 'ogc-step-bar',
                  style: {
                    display: 'flex',
                    gap: 4,
                    padding: '8px 8px 4px',
                    overflowX: 'auto',
                    flexShrink: 0,
                  },
                },
                ...pipeline.map((step, i) =>
                  h(
                    'div',
                    {
                      key: step.stepId || i,
                      style: {
                        flex: '1 0 auto',
                        minWidth: 72,
                        textAlign: 'center',
                        background: playIndex === i ? C.brandStrong : C.bgSurface,
                        border: `1.5px solid ${playIndex === i ? C.brandStrong : C.brand}`,
                        borderRadius: 8,
                        padding: '4px 6px',
                      },
                    },
                    h('div', {
                      style: {
                        fontSize: 12,
                        fontWeight: 750,
                        color: playIndex === i ? C.bgSurface : C.brandStrong,
                        lineHeight: 1.2,
                      },
                    }, step.stepId),
                    h('div', {
                      style: {
                        fontSize: 'var(--dsw-font-size-xs, 12px)',
                        fontWeight: 650,
                        color: playIndex === i ? C.brandSoft : C.labelStrong,
                        lineHeight: 1.2,
                      },
                    }, step.stepType.replace(/_/g, ' ')),
                  ),
                ),
              )
            : null,
          h(GraphCanvas, props.canvas),
          h(
            'div',
            { className: 'ogc-legend', 'data-e2e': 'canvas-legend' },
            h('span', null, h('i', { className: 'ogc-dot', style: { background: C.bgSurface, border: `1.5px solid ${C.brand}` } }), ` ${t('legendO1')}`),
            h('span', null, h('i', { className: 'ogc-dot', style: { background: C.bgSurface, border: `1.5px solid ${C.warnEdge}` } }), ` ${t('legendO2')}`),
            h('span', null, h('i', { className: 'ogc-dot', style: { background: C.bgSurface, border: `1.5px solid ${C.graphO3}` } }), ` ${t('legendO3')}`),
            h('span', null, h('i', { className: 'ogc-dot', style: { background: C.bgSurface, border: `1.5px dashed ${C.graphQueue}` } }), ` ${t('draftView')}`),
            h('span', null, h('i', { className: 'ogc-dot', style: { background: C.fill, border: `1.5px dashed ${C.graphDerived}` } }), ` ${t('derivedView')}`),
            h('span', null, h('i', { className: 'ogc-dot', style: { background: C.bgSurface, border: `1.5px solid ${C.errEdge}` } }), ` ${t('runHitLegend')}`),
          ),
          h('p', { className: 'ow-note', 'data-e2e': 'legend-summary', style: { margin: '0', padding: '4px 12px 6px' } }, t('legendHint')),
          h(
            'details',
            { className: 'ogc-legend-more', 'data-e2e': 'edge-legend-adv' },
            h('summary', null, t('edgeLegendMore')),
            h('p', { className: 'ow-note', style: { margin: '6px 12px' } }, t('edgeLegendGlossary')),
            h(
              'div',
              { className: 'ogc-edge-legend', style: { width: '100%', padding: '4px 12px 8px' } },
              h(Button,
                {
                  key: 'cross',
                  type: 'button',
                  className: edgeKindFilter === 'cross' ? 'on' : '',
                  'aria-pressed': edgeKindFilter === 'cross',
                  onClick: () => props.setEdgeKindFilter(edgeKindFilter === 'cross' ? null : 'cross'),
                  title: t('edgeLegendMore'),
                },
                h('i', { style: { borderTopColor: C.brand, borderTopWidth: 3 } }),
                t('edgeCross'),
              ),
              ...edgeKinds.map((k) =>
                h(Button,
                  {
                    key: k,
                    type: 'button',
                    className: edgeKindFilter === k ? 'on' : '',
                    'aria-pressed': edgeKindFilter === k,
                    onClick: () => props.setEdgeKindFilter(edgeKindFilter === k ? null : k),
                    title: k,
                  },
                  h('i', { style: { borderTopColor: OG_EDGE[k] ?? PALETTE.edgeLine } }),
                  k,
                ),
              ),
              edgeKindFilter
                ? h(Button, { type: 'button', 'aria-label': t('clearFilter'), onClick: () => props.setEdgeKindFilter(null) }, '×')
                : null,
            ),
          ),
        ),
  )
}
