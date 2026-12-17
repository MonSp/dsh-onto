import { h, Fragment } from './react'
import { InlineAlert } from './ui'
import { InspectorView } from './inspector'
import type { OgGraph, OgNode, OgEdge } from './graph'

/**
 * P1 批一 · 拆分步骤 9a（笔记 §2.5）：悬浮栈中的检视器条件渲染 + 包问题浮层迁出。
 * 「有选中才浮出详情；未选中不占位」语义与 InspectorView 全部 props 原样。
 */
export function InspectorHost(props: {
  t: (k: string) => string
  show: boolean
  graph: OgGraph
  node: OgNode | null
  edge: OgEdge | null
  pkg: Record<string, unknown> | null
  candidates: Array<Record<string, unknown>>
  busy: string
  readOnly: boolean
  onDraftAction: (id: string, action: 'approve' | 'reject') => void
  onClear: () => void
  stepDetail: { stepId: string; stepType: string; order?: string; label?: string; refs: string[] } | null
  pkgIssues: OgGraph['issues']
}) {
  const { t, show, stepDetail, pkgIssues } = props
  return h(
    Fragment,
    null,
    show
      ? h(InspectorView, {
          t,
          graph: props.graph,
          node: props.node,
          edge: props.edge,
          pkg: props.pkg,
          candidates: props.candidates,
          busy: props.busy,
          readOnly: props.readOnly,
          onDraftAction: props.onDraftAction,
          onClear: props.onClear,
          stepDetail,
        })
      : null,
    pkgIssues.length > 0
      ? h(
          'div',
          { className: 'ogc-float-issues' },
          h('b', { className: 'ow-note' }, `${t('pkgIssues')}（${pkgIssues.length}）`),
          ...pkgIssues.slice(0, 8).map((i, k) =>
            h(
              InlineAlert,
              { key: k, tone: i.level === 'warn' ? 'warn' : 'err' },
              h('b', null, i.code),
              ' ',
              i.message,
            )),
        )
      : null,
  )
}
