import { useState, useRef } from './react'

/**
 * P1 批一 · 拆分步骤 1（笔记 §2.5）：悬浮面板拖拽/折叠状态与把手事件。
 * 纯逻辑无 JSX 移动——GraphWorkbench 解构后 JSX 引用名不变。
 */
export function useFloatPanel(): {
  panelPos: Record<string, { left: number; top: number } | null>
  boardCollapsed: boolean
  setBoardCollapsed: (v: boolean | ((prev: boolean) => boolean)) => void
  derivedCollapsed: boolean
  setDerivedCollapsed: (v: boolean | ((prev: boolean) => boolean)) => void
  onPanelHandleDown: (e: {
    clientX: number
    clientY: number
    currentTarget: EventTarget
    target?: EventTarget | null
    pointerId?: number
    preventDefault?: () => void
    stopPropagation?: () => void
  }) => void
  onPanelHandleMove: (e: { clientX: number; clientY: number }) => void
  onPanelHandleUp: () => void
  onPanelHandleDoubleClick: (e: { currentTarget: EventTarget; target?: EventTarget | null; stopPropagation?: () => void }) => void
  panelStyle: (key: string) => { left?: number; top?: number; right?: string; bottom?: string } | undefined
} {
  /** 悬浮面板拖拽位置（相对 .ogc-stage）；key = floats | derived；null = CSS 默认位。 */
  const [panelPos, setPanelPos] = useState<Record<string, { left: number; top: number } | null>>({
    floats: null,
    derived: null,
  })
  const [boardCollapsed, setBoardCollapsed] = useState(false)
  const [derivedCollapsed, setDerivedCollapsed] = useState(false)
  const panelDragRef = useRef<{ key: string; dx: number; dy: number; stage: HTMLElement } | null>(null)

  const onPanelHandleDown = (e: {
    clientX: number
    clientY: number
    currentTarget: EventTarget
    target?: EventTarget | null
    pointerId?: number
    preventDefault?: () => void
    stopPropagation?: () => void
  }) => {
    // 折叠/关闭按钮在把手内：不进入拖拽，避免 pointer capture 吞掉 click
    const tgt = (e.target ?? null) as HTMLElement | null
    if (tgt?.closest?.('.ogc-float-toggle, .ogc-float-close')) {
      e.stopPropagation?.()
      return
    }
    const handle = e.currentTarget as HTMLElement
    const root = handle.closest('[data-panel]') as HTMLElement | null
    const stage = root?.closest('.ogc-stage') as HTMLElement | null
    if (!root || !stage) return
    const key = root.getAttribute('data-panel') || ''
    e.preventDefault?.()
    const rRect = root.getBoundingClientRect()
    const sRect = stage.getBoundingClientRect()
    const cur = panelPos[key]
    const left = cur ? cur.left : rRect.left - sRect.left
    const top = cur ? cur.top : rRect.top - sRect.top
    // stage 存进 ref：move 不再 document.querySelector（多实例/时序安全）
    panelDragRef.current = {
      key,
      dx: e.clientX - sRect.left - left,
      dy: e.clientY - sRect.top - top,
      stage,
    }
    if (typeof e.pointerId === 'number' && handle.setPointerCapture) {
      try { handle.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    }
  }

  const onPanelHandleMove = (e: { clientX: number; clientY: number }) => {
    const drag = panelDragRef.current
    if (!drag) return
    const sRect = drag.stage.getBoundingClientRect()
    const left = Math.max(0, Math.min(e.clientX - sRect.left - drag.dx, sRect.width - 100))
    const top = Math.max(0, Math.min(e.clientY - sRect.top - drag.dy, sRect.height - 36))
    setPanelPos((m) => ({ ...m, [drag.key]: { left, top } }))
  }

  const onPanelHandleUp = () => {
    panelDragRef.current = null
  }

  /** 双击把手 → 回 CSS 默认位（清掉拖拽 left/top）。 */
  const onPanelHandleDoubleClick = (e: { currentTarget: EventTarget; target?: EventTarget | null; stopPropagation?: () => void }) => {
    const tgt = (e.target ?? null) as HTMLElement | null
    if (tgt?.closest?.('.ogc-float-toggle, .ogc-float-close')) {
      e.stopPropagation?.()
      return
    }
    const handle = e.currentTarget as HTMLElement
    const root = handle.closest('[data-panel]') as HTMLElement | null
    const key = root?.getAttribute('data-panel') || ''
    if (!key) return
    setPanelPos((m) => ({ ...m, [key]: null }))
  }

  const panelStyle = (key: string): { left?: number; top?: number; right?: string; bottom?: string } | undefined => {
    const p = panelPos[key]
    if (!p) return undefined
    return { left: p.left, top: p.top, right: 'auto', bottom: 'auto' }
  }

  return {
    panelPos,
    boardCollapsed,
    setBoardCollapsed,
    derivedCollapsed,
    setDerivedCollapsed,
    onPanelHandleDown,
    onPanelHandleMove,
    onPanelHandleUp,
    onPanelHandleDoubleClick,
    panelStyle,
  }
}

/** 悬浮面板把手事件集（StatusBoard/DerivedPanel 等子组件 props 复用）。 */
export type FloatPanelHandlers = Pick<
  ReturnType<typeof useFloatPanel>,
  'onPanelHandleDown' | 'onPanelHandleMove' | 'onPanelHandleUp' | 'onPanelHandleDoubleClick'
>
