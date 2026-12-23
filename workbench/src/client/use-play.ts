import { useState, useMemo, useEffect } from './react'
import type { OgNode, OgEdge } from './graph'

export type ScStep = { stepId: string; stepType: string; order?: string; skillRefs?: string[]; label?: string }

/**
 * P1 批一 · 拆分步骤 4（笔记 §2.5）：场景聚焦 + pipeline 播放状态与推导。
 * focusSet（场景焦点集）/ playSet（当前播放步高亮集）两个 memo、enter/exitScenarioFocus、
 * 播放循环 effect 全量迁出；选择清空与视口重置经回调回主壳（state 引用名不变）。
 */
export function usePlay(opts: {
  scenarios: Array<Record<string, unknown>>
  nodes: OgNode[]
  edges: OgEdge[]
  /** 进入聚焦时清主壳选中（setSelNode/setSelectedEdge(null)）。 */
  clearSelection: () => void
  /** 进入聚焦时视口重置（setVpReset(n => n+1)）。 */
  bumpViewport: () => void
}): {
  focusScenario: string | null
  setFocusScenario: (v: string | null) => void
  playIndex: number
  setPlayIndex: (v: number | ((prev: number) => number)) => void
  playing: boolean
  setPlaying: (v: boolean | ((prev: boolean) => boolean)) => void
  playSpeed: number
  setPlaySpeed: (v: number) => void
  activeSc: Record<string, unknown> | null
  pipeline: ScStep[]
  focusSet: Set<string> | null
  playSet: Set<string> | null
  enterScenarioFocus: (id: string) => void
  exitScenarioFocus: () => void
} {
  const { scenarios, nodes, edges, clearSelection, bumpViewport } = opts
  const [focusScenario, setFocusScenario] = useState<string | null>(null)
  const [playIndex, setPlayIndex] = useState(-1)
  const [playing, setPlaying] = useState(false)
  const [playSpeed, setPlaySpeed] = useState(1)

  const activeSc = focusScenario
    ? scenarios.find((s) => String(s['id']) === focusScenario) ?? null
    : null
  const pipeline: ScStep[] = activeSc
    ? ((activeSc['pipeline'] as ScStep[] | undefined) ?? [])
    : []

  /** 场景焦点集：场景 + pipeline 引用 + 行为/规则圈定 + 图上一跳。 */
  const focusSet = useMemo(() => {
    if (!focusScenario) return null
    const sc = scenarios.find((s) => String(s['id']) === focusScenario)
    if (!sc) return null
    const set = new Set<string>([focusScenario])
    const addAll = (arr: unknown): void => {
      if (Array.isArray(arr)) arr.forEach((x) => set.add(String(x)))
    }
    addAll(sc['behaviorRefs'])
    addAll(sc['scoreRefs'])
    addAll(sc['exclusionRefs'])
    const steps = (sc['pipeline'] as ScStep[] | undefined) ?? []
    const hasBeh = Array.isArray(sc['behaviorRefs']) && (sc['behaviorRefs'] as unknown[]).length > 0
    const hasScore = Array.isArray(sc['scoreRefs']) && (sc['scoreRefs'] as unknown[]).length > 0
    const hasExcl = Array.isArray(sc['exclusionRefs']) && (sc['exclusionRefs'] as unknown[]).length > 0
    let needBeh = false
    let needScore = false
    let needExcl = false
    for (const step of steps) {
      addAll(step.skillRefs)
      if (step.stepType === 'BEHAVIOR_CALL' && !hasBeh) needBeh = true
      if (step.stepType === 'RULE_EVALUATE' && step.order === 'before-scoring' && !hasExcl) needExcl = true
      if (step.stepType === 'RULE_EVALUATE' && step.order !== 'before-scoring' && !hasScore) needScore = true
    }
    // 缺省圈定 = 与运行一致：该步作用于全量对应类型
    if (needBeh || hasBeh === false && steps.some((s) => s.stepType === 'BEHAVIOR_CALL')) {
      if (!hasBeh && steps.some((s) => s.stepType === 'BEHAVIOR_CALL')) {
        for (const n of nodes) if (n.kind === 'behavior') set.add(n.id)
      }
    }
    if (!hasScore && steps.some((s) => s.stepType === 'RULE_EVALUATE' && s.order !== 'before-scoring')) {
      for (const n of nodes) if (n.kind === 'scoreRule') set.add(n.id)
    }
    if (!hasExcl && steps.some((s) => s.stepType === 'RULE_EVALUATE' && s.order === 'before-scoring')) {
      for (const n of nodes) if (n.kind === 'exclusionRule') set.add(n.id)
    }
    // 图上与场景相连的节点（scenario-step 等）
    for (const e of edges) {
      if (e.from === focusScenario) set.add(e.to)
      if (e.to === focusScenario) set.add(e.from)
    }
    // 两跳：技能→规则、行为→锚点、场景 refs→目标（v0.2.1 全链路）
    const twoHop = new Set(['skill-rule', 'anchor', 'ref', 'behavior-ref', 'score-ref', 'exclusion-ref', 'scenario-step'])
    for (const e of edges) {
      if (twoHop.has(e.kind) && set.has(e.from)) set.add(e.to)
      if (twoHop.has(e.kind) && set.has(e.to)) set.add(e.from)
    }
    // 行为锚定的对象
    for (const e of edges) {
      if (e.kind === 'anchor' && set.has(e.from)) set.add(e.to)
      if (e.kind === 'anchor' && set.has(e.to)) set.add(e.from)
    }
    return set
  }, [focusScenario, scenarios, nodes, edges])

  /** 当前播放步的高亮 ID 集。 */
  const playSet = useMemo(() => {
    if (!focusScenario || playIndex < 0 || !pipeline[playIndex]) return null
    const step = pipeline[playIndex]
    const sc = activeSc
    const set = new Set<string>(focusScenario ? [focusScenario] : [])
    const addAll = (arr: unknown): void => {
      if (Array.isArray(arr)) arr.forEach((x) => set.add(String(x)))
    }
    if (step.stepType === 'SKILL_RUN') addAll(step.skillRefs)
    else if (step.stepType === 'BEHAVIOR_CALL') addAll(sc?.['behaviorRefs'])
    else if (step.stepType === 'RULE_EVALUATE') {
      if (step.order === 'before-scoring') addAll(sc?.['exclusionRefs'])
      else addAll(sc?.['scoreRefs'])
    } else if (step.stepType === 'HUMAN_REVIEW' || step.stepType === 'AUDIT_CHECK') {
      // 保持场景 + 已出现技能
      for (let i = 0; i <= playIndex; i++) addAll(pipeline[i].skillRefs)
    } else if (step.stepType === 'DATA_INGEST') {
      // 数据摄入：亮场景
    }
    // 行为步若未圈定，亮全部 O2 行为（与运行缺省一致）
    if (step.stepType === 'BEHAVIOR_CALL' && !(sc?.['behaviorRefs'] as unknown[] | undefined)?.length) {
      for (const n of nodes) if (n.kind === 'behavior') set.add(n.id)
    }
    if (step.stepType === 'RULE_EVALUATE' && step.order !== 'before-scoring'
        && !(sc?.['scoreRefs'] as unknown[] | undefined)?.length) {
      for (const n of nodes) if (n.kind === 'scoreRule') set.add(n.id)
    }
    if (step.stepType === 'RULE_EVALUATE' && step.order === 'before-scoring'
        && !(sc?.['exclusionRefs'] as unknown[] | undefined)?.length) {
      for (const n of nodes) if (n.kind === 'exclusionRule') set.add(n.id)
    }
    return set
  }, [focusScenario, playIndex, pipeline, activeSc, nodes])

  const enterScenarioFocus = (id: string): void => {
    clearSelection()
    setFocusScenario(id)
    setPlayIndex(-1)
    setPlaying(false)
    bumpViewport()
  }

  const exitScenarioFocus = (): void => {
    setFocusScenario(null)
    setPlayIndex(-1)
    setPlaying(false)
  }

  // 播放循环
  useEffect(() => {
    if (!playing || pipeline.length === 0) return
    const ms = Math.round(1400 / playSpeed)
    const timer = setInterval(() => {
      setPlayIndex((i) => {
        if (i >= pipeline.length - 1) {
          setPlaying(false)
          return i
        }
        return i + 1
      })
    }, ms)
    return () => clearInterval(timer)
  }, [playing, playSpeed, pipeline.length])

  return {
    focusScenario,
    setFocusScenario,
    playIndex,
    setPlayIndex,
    playing,
    setPlaying,
    playSpeed,
    setPlaySpeed,
    activeSc,
    pipeline,
    focusSet,
    playSet,
    enterScenarioFocus,
    exitScenarioFocus,
  }
}
