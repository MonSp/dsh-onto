import { useCallback, useEffect, useState } from './react'
import { unwrap, errText } from './helpers'
import type { Ctx } from './types'

/**
 * P1 批一 · 拆分步骤 2（笔记 §2.5）：状态板数据（校验分/门禁/派生事件）与
 * 只读刷新 + 唯一写盘入口收进 useStatus。
 * - loadStatus 恒走只读 summary（P0 ③：打开/切换包不落盘）；
 * - runValidate 是唯一写盘（writeQualityReport），失败经 setError 上墙
 *   （复用宿主 ErrorBanner toast 机制，由调用方注入）。
 */
export function useStatus(opts: {
  apis: Ctx
  selected: { name: string; version: string } | null
  setError: (msg: string) => void
}): {
  quality: { score?: number; errors?: unknown[]; warnings?: unknown[] } | null
  gateOk: boolean | null
  derivedOpen: boolean
  setDerivedOpen: (v: boolean | ((prev: boolean) => boolean)) => void
  derivedRuns: Array<Record<string, unknown>>
  needReviewN: number | null
  loadStatus: () => Promise<void>
  runValidate: () => Promise<void>
} {
  const { apis, selected, setError } = opts
  const [quality, setQuality] = useState<{ score?: number; errors?: unknown[]; warnings?: unknown[] } | null>(null)
  const [gateOk, setGateOk] = useState<boolean | null>(null)
  const [derivedOpen, setDerivedOpen] = useState(false)
  const [derivedRuns, setDerivedRuns] = useState<Array<Record<string, unknown>>>([])
  const [needReviewN, setNeedReviewN] = useState<number | null>(null)

  // 状态板：校验分 + 门禁（OBM 门禁模式贴在画布旁，不进主模型层）
  const loadStatus = useCallback(async (): Promise<void> => {
    if (!selected) return
    const vApi = apis.remote['ontoValidate']
    const dApi = apis.remote['ontoDerive']
    const rApi = apis.remote['ontoRuntime']
    if (vApi) {
      try {
        // P0 ③：状态板挂载/刷新一律走只读 summary（buildQualityReport，不落盘）——
        // 打开/切换包不再写 quality-report.json；写盘 validate 只在用户点「执行校验」时发生。
        const out = unwrap<{ report: Record<string, unknown> }>(
          await vApi.summary({ name: selected.name, version: selected.version }),
        )
        const rep = out.report as { score?: number; errors?: unknown[]; warnings?: unknown[] }
        setQuality({ score: rep.score, errors: rep.errors ?? [], warnings: rep.warnings ?? [] })
      } catch {
        /* 状态板校验失败不打断画布 */
      }
    }
    if (dApi) {
      try {
        const g = unwrap<Record<string, unknown>>(
          await dApi.gate({ name: selected.name, version: selected.version }),
        )
        setGateOk(g['ok'] === true)
      } catch {
        setGateOk(null)
      }
    }
    if (rApi) {
      try {
        const out = unwrap<{ runs: Array<Record<string, unknown>> }>(await rApi.listRuns())
        const runs = out.runs ?? []
        setDerivedRuns(runs.slice(0, 6))
        setNeedReviewN(runs.filter((r) => r['humanReviewRequired'] === true || r['needReview'] === true).length)
      } catch {
        setDerivedRuns([])
      }
    }
  }, [apis, selected])

  // P0 ③：状态板「执行校验」是唯一写盘入口（writeQualityReport 落 quality-report.json），
  // 用户显式点击才发生；写完回读只读 summary 刷新状态板。挂载/轮询一律走 loadStatus（summary）。
  const runValidate = useCallback(async (): Promise<void> => {
    if (!selected) return
    const vApi = apis.remote['ontoValidate']
    if (!vApi) return
    setError('')
    try {
      await vApi.validate({ name: selected.name, version: selected.version })
    } catch (e) {
      // 写盘失败必须上墙（复用 ogc-stage-banners 的 ErrorBanner toast，与 derive 按钮同机制）
      setError(errText(e))
    }
    await loadStatus()
  }, [apis, selected, loadStatus, setError])

  // 挂载/切包只读刷新（随 hook 走，调用方无需再挂 effect）
  useEffect(() => {
    void loadStatus()
  }, [loadStatus])

  return {
    quality,
    gateOk,
    derivedOpen,
    setDerivedOpen,
    derivedRuns,
    needReviewN,
    loadStatus,
    runValidate,
  }
}
