import { useState, useCallback, useEffect } from './react'
import { unwrap, errText } from './helpers'
import { confirmDialog } from './ui'
import type { OgGraph } from './graph'
import type { Ctx } from './types'

/**
 * P1 批一 · 拆分步骤 7（笔记 §2.5）：图谱数据面收敛——
 * loadGraph + 4s 轮询 + 骨架同步 effect、draftAction/batchApprove/saveSkeleton
 * 人审物化与骨架保存逻辑、共享 busy/error/info 状态全部迁出主壳。
 * state 引用名不变（纯搬家）；toast 文案经 t 注入。
 */
export function useGraphData(opts: {
  apis: Ctx
  selected: { name: string; version: string } | null
  t: (k: string) => string
  onChanged?: () => void
}): {
  graph: OgGraph | null
  candidates: Array<Record<string, unknown>>
  pkg: Record<string, unknown> | null
  skelOpen: boolean
  setSkelOpen: (v: boolean | ((prev: boolean) => boolean)) => void
  skelIds: string
  setSkelIds: (v: string) => void
  skelCode: string
  setSkelCode: (v: string) => void
  skelConfirmed: boolean
  setSkelConfirmed: (v: boolean | ((prev: boolean) => boolean)) => void
  skelGoal: string
  setSkelGoal: (v: string) => void
  skelBoundary: string
  setSkelBoundary: (v: string) => void
  skelExpected: string
  setSkelExpected: (v: string) => void
  skelCounter: string
  setSkelCounter: (v: string) => void
  busy: string
  setBusy: (v: string) => void
  error: string
  setError: (v: string) => void
  info: string
  setInfo: (v: string) => void
  loadGraph: () => Promise<void>
  draftAction: (id: string, action: 'approve' | 'reject') => void
  batchApprove: () => Promise<void>
  saveSkeleton: () => void
} {
  const { apis, selected, t, onChanged } = opts
  const api = apis.remote['ontoModel']
  const kApi = apis.remote['ontoKnowledge']

  const [graph, setGraph] = useState<OgGraph | null>(null)
  const [candidates, setCandidates] = useState<Array<Record<string, unknown>>>([])
  const [pkg, setPkg] = useState<Record<string, unknown> | null>(null)
  const [skelOpen, setSkelOpen] = useState(false)
  const [skelIds, setSkelIds] = useState('')
  const [skelCode, setSkelCode] = useState('')
  const [skelConfirmed, setSkelConfirmed] = useState(false)
  // 业务问题定义轻结构（建模前置，issue #30 差量①）：目标/边界/期望结果/反例
  const [skelGoal, setSkelGoal] = useState('')
  const [skelBoundary, setSkelBoundary] = useState('')
  const [skelExpected, setSkelExpected] = useState('')
  const [skelCounter, setSkelCounter] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')

  const loadGraph = useCallback(async (): Promise<void> => {
    if (!api || !kApi || !selected) return
    try {
      const out = unwrap<{ graph: OgGraph }>(
        await api.getGraph({ name: selected.name, version: selected.version }),
      )
      setGraph(out.graph)
      const cq = unwrap<{ items: Array<Record<string, unknown>> }>(
        await kApi.listCandidates({ packageId: selected.name }),
      )
      setCandidates(cq.items)
      const p = unwrap<{ pkg: Record<string, unknown> }>(
        await api.load({ name: selected.name, version: selected.version }),
      )
      setPkg(p.pkg)
    } catch {
      /* 画布刷新失败静默（DRAFT/空包轮询） */
    }
  }, [apis, selected])

  useEffect(() => {
    void loadGraph()
  }, [loadGraph])

  // P1 订阅刷新：轮询 revision——dsh 会话起草 / 知识库人审后画布增量生长
  useEffect(() => {
    const timer = setInterval(() => {
      void loadGraph()
    }, 4000)
    return () => clearInterval(timer)
  }, [loadGraph])

  // 骨架输入只在非编辑态同步（防轮询覆盖正在输入的内容）；problem 同步回显防重保存丢数据
  useEffect(() => {
    if (!skelOpen && graph) {
      setSkelIds(graph.skeleton ? graph.skeleton.ids.join('\n') : '')
      setSkelConfirmed(graph.skeleton ? graph.skeleton.confirmed : false)
      const p = graph.skeleton?.problem
      setSkelGoal(p?.goal ?? '')
      setSkelBoundary(p?.boundary ?? '')
      setSkelExpected((p?.expected ?? []).join('\n'))
      setSkelCounter((p?.counterexamples ?? []).join('\n'))
    }
  }, [graph, skelOpen])

  const readOnly = graph?.status === 'ISSUED'

  const draftAction = (id: string, action: 'approve' | 'reject'): void => {
    if (!selected || readOnly || !kApi) return
    void (async () => {
      setBusy(action)
      setError('')
      setInfo('')
      try {
        // 已 approved 未物化（画布仍虚线）→ 跳过 review 直接物化，防 CANDIDATE_FINALIZED 打断
        const cur = candidates.find((c) => String(c['id']) === id)
        if (!(action === 'approve' && cur?.['status'] === 'approved')) {
          unwrap(await kApi.reviewCandidate({ id, action }))
        }
        if (action === 'approve') {
          const res = unwrap<{ applied: string[]; skipped: Array<{ id: string; reason: string }> }>(
            await kApi.materialize({ name: selected.name, version: selected.version, ids: [id] }),
          )
          const reasons = res.skipped.map((s) => s.reason).join('; ')
          if (res.applied.length > 0) {
            // 物化了但有跳过 → 告警色列出原因，不吞（I6 拦截要让人看见）。
            setInfo(
              res.skipped.length > 0
                ? `✓ ${t('approveMat')}（${t('partialSkip')}: ${reasons}）`
                : `✓ ${t('approveMat')}`,
            )
          } else {
            // 一条没落地 → 不打 ✓，走错误条（实测 P1：绿勾盖住 I6 跳过原因）。
            setError(`${t('approveSkip')}: ${reasons || t('empty')}`)
          }
        } else {
          setInfo(`✓ ${t('reject')}`)
        }
        await loadGraph()
        onChanged?.()
      } catch (e) {
        setError(errText(e))
        void loadGraph()
      } finally {
        setBusy('')
      }
    })()
  }

  /**
   * E3-1 批量人审：画布全部虚线节点一次批准 + 单次 materialize 同批物化（权重归一批语义）。
   * P2-1：① 批量前确认框（防误触整包写入；P1 起走 ConfirmDialog）；② 逐条 review 失败不中断
   * （CONCLUSION_BLOCKED 等单条拒绝不拖死整批），失败项汇总进回执。
   */
  const batchApprove = async (): Promise<void> => {
    if (!selected || readOnly || !kApi || !graph) return
    const ids = graph.nodes.filter((nd) => nd.draft).map((nd) => nd.id)
    if (ids.length === 0) {
      setInfo(t('empty'))
      return
    }
    // P1 ②：window.confirm → ConfirmDialog（文案原样；批量物化前防误触语义保留）
    if (!(await confirmDialog({ message: `${t('approveAllConfirm')}\n${ids.length}` }))) return
    void (async () => {
      setBusy('batch')
      setError('')
      setInfo('')
      try {
        const byId = new Map(candidates.map((c) => [String(c['id']), c]))
        const reviewFailed: string[] = []
        for (const id of ids) {
          if (byId.get(id)?.['status'] === 'pending') {
            try {
              unwrap(await kApi.reviewCandidate({ id, action: 'approve' }))
            } catch (e) {
              reviewFailed.push(`${id}: ${errText(e)}`)
            }
          }
        }
        const res = unwrap<{ applied: string[]; skipped: Array<{ id: string; reason: string }> }>(
          await kApi.materialize({ name: selected.name, version: selected.version, ids }),
        )
        const parts = [`✓ ${t('approveAll')}：${res.applied.length}/${ids.length}`]
        if (res.skipped.length > 0) parts.push(res.skipped.map((s) => s.reason).join('; '))
        if (reviewFailed.length > 0) {
          parts.push(`${t('approveReviewFail')} ${reviewFailed.length}: ${reviewFailed.join('; ')}`)
        }
        setInfo(parts.join(' · '))
        await loadGraph()
        onChanged?.()
      } catch (e) {
        setError(errText(e))
        void loadGraph()
      } finally {
        setBusy('')
      }
    })()
  }

  const saveSkeleton = (): void => {
    if (!selected || !kApi) return
    const domainCode = skelCode.trim() || skelDomainFallback(graph)
    const ids = skelIds
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
    const list = (text: string): string[] =>
      text.split('\n').map((s) => s.trim()).filter(Boolean)
    const problem = {
      ...(skelGoal.trim() !== '' ? { goal: skelGoal.trim() } : {}),
      ...(skelBoundary.trim() !== '' ? { boundary: skelBoundary.trim() } : {}),
      ...(list(skelExpected).length > 0 ? { expected: list(skelExpected) } : {}),
      ...(list(skelCounter).length > 0 ? { counterexamples: list(skelCounter) } : {}),
    }
    void (async () => {
      setBusy('skel')
      setError('')
      setInfo('')
      try {
        unwrap(
          await kApi.saveSkeleton({
            name: selected.name,
            version: selected.version,
            domainCode,
            confirmed: skelConfirmed,
            ids,
            ...(Object.keys(problem).length > 0 ? { problem } : {}),
          }),
        )
        await loadGraph()
        setInfo(`✓ ${t('skelSave')}`)
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
        setSkelOpen(false)
      }
    })()
  }

  return {
    graph,
    candidates,
    pkg,
    skelOpen,
    setSkelOpen,
    skelIds,
    setSkelIds,
    skelCode,
    setSkelCode,
    skelConfirmed,
    setSkelConfirmed,
    skelGoal,
    setSkelGoal,
    skelBoundary,
    setSkelBoundary,
    skelExpected,
    setSkelExpected,
    skelCounter,
    setSkelCounter,
    busy,
    setBusy,
    error,
    setError,
    info,
    setInfo,
    loadGraph,
    draftAction,
    batchApprove,
    saveSkeleton,
  }
}

/** 骨架域码回退：无图谱时用包 ID 派生的占位（保存时优先 skelCode 输入）。 */
export function skelDomainFallback(graph: OgGraph | null): string {
  if (graph && graph.package) return (graph.package.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'GEN')
  return 'GEN'
}
