/* ─────────────────────────────────────────────────────────────────────────
 * 经验闭环（experience-loop P2-1）：经验列表 + 人审回填 + 新建回填 + 抽象草案
 * （反馈闭环②断链 A/B）：annotateExperience 新建/回填一体（缺卡按 RunRecord 补建）；
 * abstractExperiences 把经验聚簇成草案入人审队列（只入队不直写包），
 * includePriorVersions 放行同名历史版本经验（ISSUED 生产经验回流当前 DRAFT）。
 * ───────────────────────────────────────────────────────────────────────── */
import { h, useState, useEffect } from '../react'
import type { Ctx, ReactNode } from '../types'
import { Tag, ErrorBanner, IdCell, TimeCell, Button, Stat, Input, Select, EmptyState, Drawer, Field, Radio, Table } from '../ui'
import { unwrap, errText } from '../helpers'

/** outcome 原 token → locale key（展示本地化；提交值仍传原 token）。 */
const OUTCOME_KEY: Record<string, string> = {
  success: 'outcomeSuccess',
  partial: 'outcomePartial',
  failure: 'outcomeFailure',
  'pending-human': 'outcomePendingHuman',
}

function outcomeText(t: (k: string) => string, token: string): string {
  const key = OUTCOME_KEY[token]
  return key === undefined ? token : t(key)
}

/** runId 短 ID：截 12 字符 + …（完整值 title 可查）。 */
function shortRun(id: string): string {
  return id.length > 12 ? `${id.slice(0, 12)}…` : id
}

/**
 * 抽屉摘要行取数（清理批-8 / 整改 R1）：showExperience 返回原始 ExperienceNote——
 * packageScope 在 signature 下；reusedFrom 是 { runId, diff } 对象（列表行 rows 才是扁平串）。
 * viewNote 优先、列表行兜底；空/null 显 —。
 */
function experienceSummary(
  viewNote: Record<string, unknown> | null,
  viewRow?: { packageScope: string; reusedFrom: string | null },
): { scopeTxt: string; reusedTxt: string } {
  const note = viewNote as { signature?: { packageScope?: unknown }; reusedFrom?: unknown } | null
  const scopeRaw = note?.signature?.packageScope ?? viewRow?.packageScope ?? ''
  const reusedRawNote = note?.reusedFrom
  const reusedVal = reusedRawNote !== null && typeof reusedRawNote === 'object'
    ? (reusedRawNote as { runId?: unknown }).runId ?? null
    : reusedRawNote ?? null
  const reusedRaw = reusedVal ?? viewRow?.reusedFrom ?? null
  const scopeTxt = scopeRaw === null || scopeRaw === undefined || String(scopeRaw).trim() === '' ? '—' : String(scopeRaw)
  const reusedTxt = reusedRaw === null || reusedRaw === undefined || String(reusedRaw).trim() === '' ? '—' : String(reusedRaw)
  return { scopeTxt, reusedTxt }
}

export function ExperiencePanel(props: {
  t: (k: string) => string
  apis: Ctx
}) {
  const { t, apis } = props
  const [rows, setRows] = useState<Array<{
    runId: string
    scenarioId: string
    packageScope: string
    outcome: string
    counterexample: boolean
    reusedFrom: string | null
    misTransferJudged: boolean
    reviewFocus: string[]
    savedAt: string
  }>>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [viewRun, setViewRun] = useState('')
  const [viewNote, setViewNote] = useState<Record<string, unknown> | null>(null)
  // 回填表单（新建/回填同面：缺卡时 outcome 必填）
  const [formOutcome, setFormOutcome] = useState('')
  const [formReason, setFormReason] = useState('')
  // 三态：'' 不改 | 'true' 判误迁移 | 'false' 判非误迁移（by 取宿主身份，不收自报）
  const [formMis, setFormMis] = useState('')
  const [formNote, setFormNote] = useState('')
  const [formFocus, setFormFocus] = useState<string[]>([])
  const [focusDraft, setFocusDraft] = useState('')
  const [formCounter, setFormCounter] = useState(false)
  // 过滤（W10）：outcome chips + runId/scenario 搜索（本地过滤，不动数据）
  const [outcomeFilter, setOutcomeFilter] = useState('all')
  const [filterQuery, setFilterQuery] = useState('')
  // 新建回填：手动输入 runId（经验列表外的旧 run）
  const [newRunId, setNewRunId] = useState('')
  // 抽象草案：含同名历史版本经验（断链 B）
  const [includePrior, setIncludePrior] = useState(false)
  const [abstractOut, setAbstractOut] = useState('')
  const api = apis.remote['ontoRuntime']

  const load = () => {
    if (!api) return
    void (async () => {
      setError('')
      try {
        const out = unwrap<{ experiences: typeof rows }>(await api.listExperiences())
        setRows(out.experiences)
      } catch (e) {
        setError(errText(e))
      }
    })()
  }

  useEffect(() => {
    load()
  }, [apis])

  const review = (runId: string) => {
    if (!api) return
    void (async () => {
      setBusy('review')
      setError('')
      try {
        const patch: Record<string, unknown> = { runId }
        if (formOutcome) patch.outcome = formOutcome
        if (formReason.trim()) patch.outcomeReason = formReason
        // counterexample：新建恒随表单；回填仅在与当前值不同时发送（patch 语义，防误清机械反例）
        const currentCounter = viewNote !== null && (viewNote as { counterexample?: boolean }).counterexample === true
        if (viewNote === null || formCounter !== currentCounter) patch.counterexample = formCounter
        if (formMis === 'true' || formMis === 'false') {
          // misTransfer.by 不收自报：服务端取宿主可信身份（host:<userId>）
          patch.misTransfer = { judged: formMis === 'true', note: formNote }
        }
        if (formFocus.length > 0) patch.reviewFocus = formFocus
        const out = unwrap<{ note: Record<string, unknown> }>(await api.annotateExperience(patch as never))
        setViewNote(out.note)
        load()
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  const abstract = () => {
    if (!api) return
    void (async () => {
      setBusy('abstract')
      setError('')
      setAbstractOut('')
      try {
        const out = unwrap<{
          package: string
          skills: number
          counters: number
          queued: Array<{ id: string; name: string; targetKind: string; status: string }>
        }>(await api.abstractExperiences({ includePriorVersions: includePrior } as never))
        // 回执恒含人审口径（t('humanReview')，与工具面 humanReviewRequired 口径一致）；空簇不伪称「已入队」
        setAbstractOut(
          out.queued.length === 0
            ? `${out.package}: ${t('expAbstractNone')}（skills=${out.skills} counters=${out.counters}）· ${t('humanReview')}`
            : `${t('expAbstracted')}: ${out.package} skills=${out.skills} counters=${out.counters} → `
              + out.queued.map((q) => `${q.id}(${q.targetKind}/${q.status})`).join(', ')
              + ` · ${t('humanReview')}`,
        )
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  const openNote = (runId: string) => {
    if (!api) return
    void (async () => {
      setBusy('show')
      setError('')
      setViewRun(runId)
      setFormOutcome('')
      setFormReason('')
      setFormMis('')
      setFormNote('')
      setFormCounter(false)
      setFormFocus([])
      setFocusDraft('')
      try {
        const out = unwrap<{ note: Record<string, unknown> }>(await api.showExperience({ runId }))
        setViewNote(out.note)
        const focus = (out.note as { reviewFocus?: string[] }).reviewFocus
        if (Array.isArray(focus)) setFormFocus([...new Set(focus)])
        // 表单反例勾选回显当前值（回填按差异发送，可清除机械置位的反例）
        setFormCounter((out.note as { counterexample?: boolean }).counterexample === true)
      } catch (e) {
        // 缺卡（S5.4.2 前旧 run）→ 新建模式：回填即补建；其它错误显式上墙、不静默进「新建」
        setViewNote(null)
        const msg = errText(e)
        setError(/not[-_ ]?found|不存在/i.test(msg) ? '' : msg)
      } finally {
        setBusy('')
      }
    })()
  }

  const startCreate = () => {
    const runId = newRunId.trim()
    if (runId === '') return
    setViewRun(runId)
    setViewNote(null)
    setFormOutcome('')
    setFormReason('')
    setFormMis('')
    setFormNote('')
    setFormCounter(false)
    setFormFocus([])
    setFocusDraft('')
  }

  const addFocusTag = (raw: string): void => {
    const parts = raw.split(/[,，]+/).map((s) => s.trim()).filter((s) => s !== '')
    setFocusDraft('') // 空串/空白输入同样清空草稿（清理批-9）：draft 不再滞留无效文本
    if (parts.length === 0) return
    setFormFocus((arr) => {
      let next = arr
      for (const p of parts) if (!next.includes(p)) next = [...next, p]
      return next
    })
  }
  const removeFocusTag = (tag: string): void => setFormFocus((arr) => arr.filter((x) => x !== tag))

  const closeDrawer = (): void => {
    setViewRun('')
    setViewNote(null)
    setFormOutcome('')
    setFormReason('')
    setFormMis('')
    setFormNote('')
    setFormCounter(false)
    setFormFocus([])
    setFocusDraft('')
  }

  // 过滤（W10）：outcome chips + runId/scenario 搜索（本地过滤）
  const q = filterQuery.trim().toLowerCase()
  const filteredRows = rows.filter((r) =>
    (outcomeFilter === 'all' || r.outcome === outcomeFilter)
    && (q === '' || r.runId.toLowerCase().includes(q) || r.scenarioId.toLowerCase().includes(q)))

  const backfillForm = (): ReactNode => {
    // 摘要行（清理批-8 / 整改 R1）：showExperience 原始 note 形状与列表行不同——统一经 experienceSummary 取数
    const viewRow = rows.find((r) => r.runId === viewRun)
    const { scopeTxt, reusedTxt } = experienceSummary(viewNote, viewRow)
    return h(
      'div',
      { className: 'ow-form' },
      h(
        'div',
        { className: 'ow-row' },
        h(Stat, {},
          h(IdCell, { value: viewRun }),
          viewNote === null ? `（${t('expCreateTitle')}）` : ''),
        h('span', { className: 'ow-label' }, 'packageScope'),
        h('span', { className: 'ow-note' }, scopeTxt),
        h('span', { className: 'ow-label' }, 'reusedFrom'),
        h('span', { className: 'ow-note' }, reusedTxt),
      ),
      h(Field, { label: t('expOutcome') },
        h(Select, {
          'aria-label': t('expOutcome'),
          value: formOutcome,
          onChange: (e: { target: { value: string } }) => setFormOutcome(e.target.value),
        },
          h('option', { value: '' }, '—'),
          h('option', { value: 'success' }, outcomeText(t, 'success')),
          h('option', { value: 'partial' }, outcomeText(t, 'partial')),
          h('option', { value: 'failure' }, outcomeText(t, 'failure')),
          h('option', { value: 'pending-human' }, outcomeText(t, 'pending-human')))),
      h(Field, { label: t('expReason') },
        h(Input, {
          placeholder: t('expReason'),
          'aria-label': t('expReason'),
          value: formReason,
          onChange: (e: { target: { value: string } }) => setFormReason(e.target.value),
        })),
      viewNote === null
        ? h('label', { className: 'ow-note', style: { display: 'inline-flex', gap: 6, alignItems: 'center' } },
            h('input', {
              type: 'checkbox',
              checked: formCounter,
              onChange: () => setFormCounter((v: boolean) => !v),
            }),
            t('expCounter'))
        : null,
      // 误迁移判定：三态中文 Radio（内部值仍 ''|'true'|'false'；判定人=宿主身份，不收自报）
      h(Field, { label: t('expMis') },
        h(
          'div',
          { className: 'ow-row' },
          ...([
            ['', 'expMisUnset'],
            ['true', 'expMisYes'],
            ['false', 'expMisNo'],
          ] as const).map(([val, labelKey]) =>
            h('label', { key: val || 'unset', className: 'ow-note', style: { display: 'inline-flex', gap: 6, alignItems: 'center' } },
              h(Radio, {
                name: 'exp-mis-transfer',
                checked: formMis === val,
                onChange: () => setFormMis(val),
              }),
              t(labelKey)),
          ),
        ),
      ),
      formMis !== ''
        ? h(Input, {
            placeholder: t('expMisNote'),
            'aria-label': t('expMisNote'),
            value: formNote,
            onChange: (e: { target: { value: string } }) => setFormNote(e.target.value),
          })
        : null,
      // 复核关注：chips + 输入框（Enter/逗号新增、去重、空串拒；提交为字符串数组）
      h(Field, { label: t('expFocus') },
        h(
          'div',
          { className: 'ow-row' },
          ...formFocus.map((tag) =>
            h('span', { key: tag, className: 'ow-tag' },
              tag,
              h('span', {
                role: 'button',
                'aria-label': `${t('delete')} ${tag}`,
                tabIndex: 0,
                style: { marginLeft: 4, cursor: 'pointer' },
                onClick: () => removeFocusTag(tag),
                onKeyDown: (e: { key: string; preventDefault?: () => void }) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault?.()
                    removeFocusTag(tag)
                  }
                },
              }, '×'),
            ),
          ),
          h(Input, {
            placeholder: t('expFocusAdd'),
            'aria-label': t('expFocus'),
            value: focusDraft,
            onChange: (e: { target: { value: string } }) => setFocusDraft(e.target.value),
            onKeyDown: (e: { key: string; preventDefault?: () => void }) => {
              if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
                e.preventDefault?.()
                addFocusTag(focusDraft)
              }
            },
          }),
        ),
      ),
      h(Button,
        {
          kind: 'default',
          disabled:
            !!busy ||
            // 新建须 outcome（人审定性）；回填至少一项
            (viewNote === null && !formOutcome) ||
            (!formOutcome && !formReason.trim() && formMis === '' && formFocus.length === 0 && !formCounter),
          onClick: () => review(viewRun),
        },
        t('expReviewBtn'),
      ),
      h('span', { className: 'ow-note' }, t('expMisByHost')),
    )
  }

  return h(
    'div',
    { className: 'ow-card' },
    h('h3', { className: 'ow-h2' }, t('expTitle')),
    h('p', { className: 'ow-note' }, t('expReviewHint')),
    h(ErrorBanner, { text: error }),
    h(
      'div',
      { className: 'ow-row' },
      h(Button, { kind: 'ghost', disabled: !!busy, onClick: () => load() }, t('refresh')),
      h(Input, {
        'aria-label': t('expRunId'),
        placeholder: t('expRunId'),
        value: newRunId,
        onChange: (e: { target: { value: string } }) => setNewRunId(e.target.value),
      }),
      h(Button, {
        kind: 'ghost',
        disabled: !!busy || newRunId.trim() === '',
        onClick: () => startCreate(),
      }, t('expCreateBtn')),
      h(Button, {
        kind: 'default',
        disabled: !!busy,
        onClick: () => abstract(),
      }, t('expAbstractBtn')),
      h('label', { className: 'ow-note', style: { display: 'inline-flex', gap: '4px', alignItems: 'center' } },
        h('input', {
          type: 'checkbox',
          checked: includePrior,
          onChange: (e: { target: { checked: boolean } }) => setIncludePrior(e.target.checked),
        }),
        t('expIncludePrior'),
      ),
    ),
    h('p', { className: 'ow-note' }, t('expAbstractHint')),
    abstractOut ? h('p', { className: 'ow-note' }, abstractOut) : null,
    // 过滤（W10）：outcome chips + runId/scenario 搜索（本地过滤，不动数据）
    h(
      'div',
      { className: 'ow-row' },
      ...([
        ['all', ''],
        ['success', 'success'],
        ['partial', 'partial'],
        ['failure', 'failure'],
        ['pending-human', 'pending-human'],
      ] as const).map(([val, token]) =>
        h(Button, {
          key: val,
          kind: outcomeFilter === val ? 'primary' : 'ghost',
          'aria-pressed': outcomeFilter === val,
          onClick: () => setOutcomeFilter(val),
        }, val === 'all' ? t('filterAll') : outcomeText(t, token)),
      ),
      h(Input, {
        'aria-label': t('expSearchPh'),
        placeholder: t('expSearchPh'),
        value: filterQuery,
        onChange: (e: { target: { value: string } }) => setFilterQuery(e.target.value),
      }),
    ),
    filteredRows.length > 0
      ? h('div', { 'data-e2e': 'exp-list' }, h(Table, {
          columns: [
            ...((() => {
              const anyFlags = filteredRows.some((r) => r.counterexample || r.misTransferJudged)
              if (!anyFlags) return []
              return [{
                key: 'flags',
                label: t('expColFlags'),
                renderer: (_r: Record<string, unknown>, i: number) => {
                  const r = filteredRows[i]
                  return h('span', { className: 'ow-note' },
                    `${t('expCounter')}: ${r.counterexample ? '✓' : '—'} · ${t('expMis')}: ${r.misTransferJudged ? '✓' : '—'}`)
                },
              }]
            })()),
            { key: 'run', label: t('runId'), renderer: (_, i) => h('span', { className: 'ow-mono', title: filteredRows[i].runId }, shortRun(filteredRows[i].runId)) },
            { key: 'scenario', label: t('scenario'), renderer: (_, i) => filteredRows[i].scenarioId },
            {
              key: 'outcome',
              label: t('expOutcome'),
              renderer: (_, i) => h(Tag, {
                text: outcomeText(t, filteredRows[i].outcome),
                tone: filteredRows[i].outcome === 'success' ? 'ok' : filteredRows[i].outcome === 'failure' ? 'err' : 'warn',
              }),
            },
            {
              key: 'focusCount',
              label: t('expColFocusCount'),
              renderer: (_, i) => filteredRows[i].reviewFocus.length > 0
                ? h('span', { title: filteredRows[i].reviewFocus.join(', ') }, `${filteredRows[i].reviewFocus.length}`)
                : '—',
            },
            { key: 'savedAt', label: t('savedAt'), renderer: (_, i) => h(TimeCell, { value: filteredRows[i].savedAt }) },
            {
              key: 'actions',
              label: t('actions'),
              renderer: (_, i) => h(Button, { kind: 'default', disabled: !!busy, onClick: () => openNote(filteredRows[i].runId) }, t('expReviewBtn')),
            },
          ],
          rows: filteredRows.map((r) => ({ runId: r.runId, scenarioId: r.scenarioId })),
          rowKey: (_, i) => filteredRows[i].runId,
          emptyRow: false,
        }))
      : h(EmptyState, { text: t('empty') }),
    // 详情 + 回填表单同屏（W10：右侧 Drawer，不再挤在列表行内）
    h(Drawer, {
      open: viewRun !== '',
      onClose: closeDrawer,
      title: t('expDrawerTitle'),
      side: 'right',
    },
      viewRun !== '' ? backfillForm() : null,
    ),
  )
}
