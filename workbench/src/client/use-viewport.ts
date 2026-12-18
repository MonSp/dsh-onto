import { useState } from './react'
import { isCrossLayerEdge, type OgGraph } from './graph'

/**
 * P1 批一 · 拆分步骤 10（笔记 §2.5）：视口感知收口——层过滤/边过滤/搜索/焦点/
 * 视口重置/标签密度/布局偏好 7 个 state + runSearch + visibleGraph 推导迁出。
 * state 引用名不变；搜索命中/未命中经回调回主壳（聚焦节点/提示）。
 */
export function useViewport(opts: {
  g: OgGraph
  focusSet: Set<string> | null
  focusScenario: string | null
  /** 搜索命中：主壳聚焦该节点（清边选中）。 */
  onHit: (id: string) => void
  /** 搜索未命中：主壳空态提示。 */
  onMiss: () => void
}): {
  layerFilter: 'all' | 'O1' | 'O2' | 'O3'
  setLayerFilter: (v: 'all' | 'O1' | 'O2' | 'O3') => void
  searchQ: string
  setSearchQ: (v: string) => void
  focusId: string | null
  vpReset: number
  setVpReset: (v: number | ((prev: number) => number)) => void
  edgeKindFilter: string | null
  setEdgeKindFilter: (v: string | null) => void
  layoutPref: 'force' | 'column' | 'chain'
  setLayoutPref: (v: 'force' | 'column' | 'chain') => void
  labelMode: 'main' | 'all' | 'hover'
  setLabelMode: (v: 'main' | 'all' | 'hover') => void
  runSearch: () => void
  visibleGraph: OgGraph
} {
  const { g, focusSet, focusScenario, onHit, onMiss } = opts
  const [layerFilter, setLayerFilter] = useState<'all' | 'O1' | 'O2' | 'O3'>('all')
  const [searchQ, setSearchQ] = useState('')
  const [focusId, setFocusId] = useState<string | null>(null)
  const [vpReset, setVpReset] = useState(0)
  const [edgeKindFilter, setEdgeKindFilter] = useState<string | null>(null)
  /** 用户布局偏好；聚焦场景时强制步骤链。 */
  const [layoutPref, setLayoutPref] = useState<'force' | 'column' | 'chain'>('force')
  // W2 收尾：默认 'all'（旧默认 'main' 致大量节点无文字，审计 §4.2）——密度仍可经顶栏切换
  const [labelMode, setLabelMode] = useState<'main' | 'all' | 'hover'>('all')

  const runSearch = (): void => {
    const q = searchQ.trim().toLowerCase()
    if (!q) return
    const hit = g.nodes.find((n) => n.name.toLowerCase().includes(q) || n.id.toLowerCase().includes(q))
    if (hit) {
      setFocusId(`${hit.id}#${Date.now()}`)
      onHit(hit.id)
    } else {
      onMiss()
    }
  }

  // 层过滤后的图（画布主表面）
  let visNodes = layerFilter === 'all'
    ? g.nodes
    : g.nodes.filter((n) => n.draft || n.layer === layerFilter)
  const layerById = new Map(g.nodes.map((n) => [n.id, n.layer] as const))
  let visEdges =
    edgeKindFilter === 'cross'
      ? g.edges.filter((e) => isCrossLayerEdge(e.kind, layerById.get(e.from), layerById.get(e.to)))
      : edgeKindFilter
        ? g.edges.filter((e) => e.kind === edgeKindFilter)
        : g.edges
  // 场景步骤链：只显示焦点节点（横向编排更清晰）；其余模式保留全图靠 dim
  if (focusSet && focusScenario) {
    visNodes = visNodes.filter((n) => focusSet.has(n.id))
    visEdges = visEdges.filter((e) => focusSet.has(e.from) && focusSet.has(e.to))
  }
  const visibleGraph: OgGraph = { ...g, nodes: visNodes, edges: visEdges }

  return {
    layerFilter,
    setLayerFilter,
    searchQ,
    setSearchQ,
    focusId,
    vpReset,
    setVpReset,
    edgeKindFilter,
    setEdgeKindFilter,
    layoutPref,
    setLayoutPref,
    labelMode,
    setLabelMode,
    runSearch,
    visibleGraph,
  }
}
