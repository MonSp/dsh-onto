import { h, useState, useEffect, useCallback, useMemo, useRef } from '../react'
import type { ReactNode } from '../types'
import type { Ctx } from '../types'
import { Tag, Row, Card, ErrorBanner, OkBanner, Loading, Field, PipelineView, Button, Stat, Steps, confirmDialog } from '../ui'
import { unwrap, errText, fmt, fmtNum, fmtTime } from '../helpers'

/* ═══════════════════════════════════════════════════════════════
 * 校验派生
 * ═══════════════════════════════════════════════════════════════ */

export function ValidatePanel(props: {
  t: (k: string) => string
  apis: Ctx
  selected: { name: string; version: string } | null
  /** P2 批二 W6：失败项修复入口（跳到建模面）。 */
  onJump?: (tab: 'model') => void
}) {
  const { t, apis, selected } = props
  const vApi = apis.remote['ontoValidate']
  const dApi = apis.remote['ontoDerive']
  const [report, setReport] = useState<Record<string, unknown> | null>(null)
  const [gate, setGate] = useState<Record<string, unknown> | null>(null)
  const [deriveInfo, setDeriveInfo] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  // D11：签发前一键预检清单（校验写盘 → 派生 → 加载门禁；签发动作仍人工）
  const [preflight, setPreflight] = useState<string[] | null>(null)
  // W6：一键预检步骤回显（校验 → 派生 → 门禁；失败即停，当前步停住）
  const [preflightSteps, setPreflightSteps] = useState<Array<{ key: string; label: string; state: 'done' | 'current' | 'todo' }> | null>(null)
  // 切包代次（清理批-12）：act 在途完成时比对——旧包响应不得写入新包状态
  const selGen = useRef(0)

  // 切包/重选：先清上一包状态板/结果/预检回显（防跨包串显）；在途 busy 一并复位
  // （清理批-12：act 旧包响应按代次丢弃，不依赖 finally 清 busy——防卡死）
  useEffect(() => {
    setReport(null)
    setGate(null)
    setDeriveInfo('')
    setPreflight(null)
    setPreflightSteps(null)
    setError('')
    setBusy('')
    selGen.current++
  }, [selected])

  // P0 ③：面板挂载/切包一律只读——summary（质量分，不落盘）+ gate（派生漂移提示）；
  // 写盘 validate 只由「一键预检」「执行校验」等显式按钮触发（见下）。
  useEffect(() => {
    if (!selected || !vApi) return
    let alive = true
    void (async () => {
      try {
        const out = unwrap<{ report: Record<string, unknown> }>(
          await vApi.summary({ name: selected.name, version: selected.version }),
        )
        if (alive) setReport(out.report)
      } catch {
        // 只读摘要失败不打断面板，但必须清空——防切包后跨包串显上一包分数/错误清单
        if (alive) setReport(null)
      }
    })()
    return () => {
      alive = false
    }
  }, [apis, selected])
  useEffect(() => {
    if (!selected || !dApi) return
    let alive = true
    void (async () => {
      try {
        const g = unwrap<Record<string, unknown>>(
          await dApi.gate({ name: selected.name, version: selected.version }),
        )
        if (alive) setGate(g)
      } catch {
        if (alive) setGate(null)
      }
    })()
    return () => {
      alive = false
    }
  }, [apis, selected])

  const act = async (label: string, fn: (alive: () => boolean) => Promise<void>) => {
    const gen = selGen.current
    const alive = (): boolean => gen === selGen.current
    setBusy(label)
    setError('')
    try {
      await fn(alive)
    } catch (e) {
      if (alive()) setError(errText(e)) // 旧包在途错误不落新包错误条
    } finally {
      if (alive()) setBusy('') // 旧包代次：busy 已由切包效应复位，不覆盖新包在途 busy
    }
  }

  if (!selected) return h('div', { className: 'ow-card' }, h('p', { className: 'ow-note' }, t('none')))
  const r = report as { score?: number; passed?: boolean; generatedAt?: string; errors?: Array<Record<string, string>>; warnings?: Array<Record<string, string>>; info?: Array<Record<string, string>> } | null
  const errN = r ? (r.errors?.length ?? 0) : null
  const gateTag = gate === null
    ? h(Tag, { text: `${t('deriveGate')}: ${t('gateUnknown')}` })
    : gate['ok'] === true
      ? h(Tag, { text: `${t('deriveGate')}: ${t('gateOk')}`, tone: 'ok' })
      : h(Tag, {
          text: `${t('deriveGate')}: ${t('drift')}${gate['reason'] ? `: ${String(gate['reason'])}` : ''}`,
          tone: 'err',
        })

  return h(
    'div',
    { className: 'ow-card' },
    h('h3', { className: 'ow-h2' }, t('tabValidate')),
    h('div', { className: 'ow-row' }, h(Loading, { text: busy ? `${t('busy')} (${busy})` : '' })),
    h(ErrorBanner, { text: error }),
    // W6 首屏状态板：质量分 / passed Tag / 错误数 / 警告数 / 派生门禁（drift 显式上墙）
    (() => {
      const sc = typeof r?.score === 'number' ? r.score : null
      const low = sc !== null && sc < 60
      return h(
        'div',
        { className: 'ow-row' },
        h(Tag, {
          text: `${t('score')} ${fmtNum(r?.score)}${low ? ` · ${t('qualityLowHint')}` : ''}`,
          tone: r ? (low ? 'warn' : r.passed ? 'ok' : 'err') : undefined,
        }),
        h(Tag, {
          text: r === null ? t('gateUnknown') : r.passed ? t('validateNoErrors') : t('failed'),
          tone: r === null ? undefined : r.passed ? 'ok' : 'err',
        }),
      h(Stat, {}, `${t('errors')} ${errN === null ? '—' : errN}`),
        h(Stat, { tone: r && (r.warnings?.length ?? 0) > 0 ? 'warn' : undefined }, `${t('warnings')} ${r ? (r.warnings?.length ?? 0) : '—'}`),
        gateTag,
      )
    })(),
    r !== null
      ? h('p', { className: 'ow-note', 'data-e2e': 'validate-scope-note' }, t('validateScopeNote'))
      : null,
    // 门禁口径（R46 B01）：漂移是加载期门禁，与「签发看错误数」的关系说清
    gate !== null && gate['ok'] === false
      ? h('p', { className: 'ow-note', 'data-e2e': 'gate-drift-note' }, t('gateDriftNote'))
      : null,
    // 口径对账（R45 B02）：live summary 的生成时间——与计量页读的持久报告判先后
    r !== null && r.generatedAt !== undefined
      ? h(
          'p',
          { className: 'ow-note', 'data-e2e': 'validate-generated', title: String(r.generatedAt) },
          `${t('metricsGeneratedAt')}: ${fmtTime(r.generatedAt)}`,
        )
      : null,
    // 主 CTA「一键预检」（primary）+ 次级 ghost 组（单独执行校验 / 派生 / 门禁）
    h(
      'div',
      { className: 'ow-row' },
      h(Button,
        {
          kind: 'primary',
          disabled: !!busy,
          onClick: () =>
            void (async () => {
              // 写盘前显式确认：明示将写入 quality-report.json 并重派生 derived/；取消不写盘
              if (!(await confirmDialog({ message: t('preflightConfirm') }))) return
              await act('preflight', async (alive) => {
                const lines: string[] = []
                // 步骤 1/3：校验（写盘 quality-report.json）
                setPreflightSteps([
                  { key: 'validate', label: t('stepValidate'), state: 'current' },
                  { key: 'derive', label: t('stepDerive'), state: 'todo' },
                  { key: 'gate', label: t('stepGate'), state: 'todo' },
                ])
                const vOut = unwrap<{ report: Record<string, unknown> }>(
                  await vApi!.validate({ name: selected.name, version: selected.version }),
                )
                if (!alive()) return // 清理批-12：切包后旧包在校验响应不得写新包状态
                setReport(vOut.report)
                const vr = vOut.report as { score?: number; errors?: unknown[]; warnings?: unknown[] }
                const eN = (vr.errors ?? []).length
                const warnN = (vr.warnings ?? []).length
                lines.push(
                  eN === 0
                    ? t('pfValidateOk').replace('{score}', fmtNum(vr.score)).replace('{warn}', String(warnN))
                    : t('pfValidateFail').replace('{errors}', String(eN)),
                )
                if (eN > 0) {
                  // 失败即停：不派生、不写 derived/（当前步停在校验）
                  setPreflight(lines)
                  return
                }
                // 步骤 2/3：派生（写 derived/** + manifest）
                setPreflightSteps([
                  { key: 'validate', label: t('stepValidate'), state: 'done' },
                  { key: 'derive', label: t('stepDerive'), state: 'current' },
                  { key: 'gate', label: t('stepGate'), state: 'todo' },
                ])
                const dOut = unwrap<{ sources: number; derived: number; sourceDigest: string }>(
                  await dApi!.derive({ name: selected.name, version: selected.version }),
                )
                if (!alive()) return // 清理批-12：派生响应过期即弃
                setDeriveInfo(`sources=${dOut.sources} derived=${dOut.derived} digest=${dOut.sourceDigest.slice(0, 12)}…`)
                lines.push(t('pfDeriveOk').replace('{sources}', String(dOut.sources)).replace('{derived}', String(dOut.derived)))
                // 步骤 3/3：加载门禁
                setPreflightSteps([
                  { key: 'validate', label: t('stepValidate'), state: 'done' },
                  { key: 'derive', label: t('stepDerive'), state: 'done' },
                  { key: 'gate', label: t('stepGate'), state: 'current' },
                ])
                const g = unwrap<Record<string, unknown>>(
                  await dApi!.gate({ name: selected.name, version: selected.version }),
                )
                if (!alive()) return // 清理批-12：门禁响应过期即弃
                setGate(g)
                lines.push(g['ok'] ? t('pfGateOk') : t('pfGateFail').replace('{reason}', () => String(g['reason'] ?? '')))
                if (g['ok']) lines.push(t('pfIssueHint'))
                setPreflightSteps([
                  { key: 'validate', label: t('stepValidate'), state: 'done' },
                  { key: 'derive', label: t('stepDerive'), state: 'done' },
                  { key: 'gate', label: t('stepGate'), state: g['ok'] ? 'done' : 'current' },
                ])
                setPreflight(lines)
              })
            })(),
        },
        busy === 'preflight' ? t('busy') : t('preflightRun'),
      ),
    ),
    h(
      'details',
      { className: 'ow-adv', 'data-e2e': 'validate-more' },
      h('summary', null, t('moreSingleActions')),
      h(
        'div',
        { className: 'ow-row', style: { marginTop: 8 } },
          h(Button,
            {
              kind: 'ghost',
              disabled: !!busy,
              onClick: () =>
                void act('validate', async (alive) => {
                  const out = unwrap<{ report: Record<string, unknown> }>(await vApi!.validate({ name: selected.name, version: selected.version }))
                  if (!alive()) return // 清理批-12
                  setReport(out.report)
                }),
            },
            busy === 'validate' ? t('busy') : t('validateBtn'),
          ),
          h(Button,
            {
              kind: 'ghost',
              disabled: !!busy,
              onClick: () =>
                void act('derive', async (alive) => {
                  const out = unwrap<{ sources: number; derived: number; sourceDigest: string }>(
                    await dApi!.derive({ name: selected.name, version: selected.version }),
                  )
                  if (!alive()) return // 清理批-12
                  setDeriveInfo(`sources=${out.sources} derived=${out.derived} digest=${out.sourceDigest.slice(0, 12)}…`)
                }),
            },
            busy === 'derive' ? t('busy') : t('deriveBtn'),
          ),
          h(Button,
            {
              kind: 'ghost',
              disabled: !!busy,
              onClick: () =>
                void act('gate', async (alive) => {
                  const out = unwrap<Record<string, unknown>>(await dApi!.gate({ name: selected.name, version: selected.version }))
                  if (!alive()) return // 清理批-12
                  setGate(out)
                }),
            },
            busy === 'gate' ? t('busy') : t('gateBtn'),
          ),
      ),
    ),
    // 预检步骤回显（校验 → 派生 → 门禁；静态 Steps，无点击）
    preflightSteps
      ? h(Steps, {
          steps: preflightSteps,
          current: preflightSteps.findIndex((s) => s.state === 'current'),
        })
      : null,
    preflight
      ? h(
          'div',
          { key: 'preflight', style: { marginTop: 8, display: 'flex', flexDirection: 'column', gap: 2 } },
          ...preflight.map((l, i) => h('div', { key: i, className: 'ow-note' }, l)),
        )
      : null,
    deriveInfo ? h('p', { className: 'ow-note' }, deriveInfo) : null,
    r
      ? h(
          'div',
          null,
          // 无 error 时给出「可提交评审 / 签发」指引（签发仍人工）
          errN === 0 ? h('p', { className: 'ow-note' }, t('validateOkHint')) : null,
          ...(['errors', 'warnings', 'info'] as const).map((level) => {
            const list = (r[level] ?? []) as Array<Record<string, string>>
            if (list.length === 0) {
              return h(
                'div',
                { key: level },
                h('div', { className: 'ow-label' }, `${t(level)} 0`),
                h('p', { className: 'ow-note' }, level === 'errors' ? t('noErrors') : '—'),
              )
            }
            if (level === 'warnings') {
              const groups = new Map<string, Array<Record<string, string>>>()
              for (const issue of list) {
                const code = issue['code'] ?? 'OTHER'
                const arr = groups.get(code)
                if (arr === undefined) groups.set(code, [issue])
                else arr.push(issue)
              }
              const lowPriority = (code: string): boolean => code === 'ID_UNREFERENCED'
              const sorted = [...groups.entries()].sort((a, b) =>
                Number(lowPriority(a[0])) - Number(lowPriority(b[0]))
                || a[1].length - b[1].length
                || (a[0] < b[0] ? -1 : 1))
              const codeLabel = (code: string): string =>
                code === 'ID_UNREFERENCED' ? t('warnIdUnref') : code === 'EXCL_REFS_MISSING' ? t('warnExclRefs') : code
              return h(
                'div',
                { key: level, className: 'ow-warn-groups' },
                h('div', { className: 'ow-label' }, `${t(level)} ${list.length}（${sorted.map(([code, rows]) => `${codeLabel(code)}×${rows.length}`).join(' / ')}）`),
                ...sorted.map(([code, rows], gi) =>
                  h(
                    'details',
                    { key: code, className: 'ow-warn-group', open: gi === 0 && !(lowPriority(code) && sorted.length > 1) },
                    h('summary', null, h('span', { title: code }, h(Tag, { text: codeLabel(code), tone: 'warn' })), h('span', { className: 'ow-note' }, ` × ${rows.length}`)),
                    h(
                      'table',
                      { className: 'ow-table' },
                      h('tbody', null, ...rows.map((issue, i) => {
                        const whereRaw = String(issue['where'] ?? '')
                        const wm = /^(\S+) (\S+)$/.exec(whereRaw)
                        const where = wm !== null && wm[2].startsWith(`${wm[1]}-`) ? wm[2] : whereRaw
                        const msg = String(issue['message'] ?? '')
                        const humanMsg = msg
                          .replace(/\s+exclusionRefs/g, t('termExclusionRefs'))
                          .replace(/exclusionRefs/g, t('termExclusionRefs'))
                        const line = code === 'ID_UNREFERENCED' && where !== ''
                          ? `${where} ${t('unreferencedSuffix')}`
                          : (where !== '' && humanMsg.startsWith(`${where} `) ? humanMsg : `${where} ${humanMsg}`.trim())
                        return h('tr', { key: i }, h('td', { className: 'ow-mono' }, line))
                      })),
                    ),
                  ),
                ),
              )
            }
            return h(
              'div',
              { key: level },
              h('div', { className: 'ow-label' }, `${t(level)} ${list.length}`),
              h(
                'table',
                { className: 'ow-table' },
                h('tbody', null, ...list.map((issue, i: number) =>
                  h(
                    'tr',
                    { key: i },
                    h('td', null, h('span', { title: String(issue['code'] ?? '') }, h(Tag, {
                      text: level === 'info' && issue['code'] === 'COVERAGE' ? t('infoCoverage') : String(issue['code'] ?? ''),
                      tone: level === 'errors' ? 'err' : undefined,
                    }))),
                    h('td', { className: 'ow-mono' }, `${String(issue['where'] ?? '').replace(/^[A-Z]{2,4} (?=[A-Z]{2,4}-)/, '')} ${String(issue['message'] ?? '').replace(/^package\s+/, '')}`),
                    level === 'errors'
                      ? h('td', null, h(Button, {
                          kind: 'ghost',
                          disabled: !props.onJump,
                          onClick: () => props.onJump?.('model'),
                        }, t('goFixModel')))
                      : null,
                  ),
                )),
              ),
            )
          }),
        )
      : null,
  )
}
