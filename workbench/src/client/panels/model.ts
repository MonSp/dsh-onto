import { h, useState, useEffect, useCallback, useMemo, useRef } from '../react'
import type { ReactNode } from '../types'
import type { Ctx } from '../types'
import { Tag, Row, Card, ErrorBanner, OkBanner, Loading, Field, PipelineView, confirmDialog, Button, Stat, Input, Select, Textarea, EmptyState, Table, InlineAlert, Checkbox } from '../ui'
import { unwrap, errText, fmt, fmtNum } from '../helpers'
import { GraphWorkbench } from '../workbench'
import {
  type ElemKind, ELEM_LABEL, type ElemEdit, type AttrRow,
  emptyFormData, collectAllIds, toFormData, fromFormData,
  parseAttrRows, attrRowsToLines, jsonArrayRows, orderInputValue,
} from '../form'

/** 结构化行态守卫：inputs/pipeline 数组元素可能是原始项（原样保留，仅对象行走编辑器）。 */
const isRec = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x)

/** 高级 JSON 通道错误态口径（openEdit 复位 + setAdvField 共用）：'' 正常 / 错误键。 */
const jsonErrOf = (raw: string): string => {
  try {
    const v = JSON.parse(raw || '[]')
    return Array.isArray(v) ? '' : 'errMustBeArray'
  } catch {
    return 'errInvalidJson'
  }
}

/** pipeline 行「原为 number」order 来源标记（清理批-14b / 整改 R3）：开面/结构替换时按行态记录，与后续 row 类型解耦。 */
const orderNumSrcOf = (rows: unknown[]): Record<number, boolean> => {
  const m: Record<number, boolean> = {}
  rows.forEach((r, j) => {
    if (isRec(r) && typeof r['order'] === 'number') m[j] = true
  })
  return m
}

export function ModelPanel(props: {
  t: (k: string) => string
  apis: Ctx
  selected: { name: string; version: string } | null
}) {
  const { t, apis, selected } = props
  const [pkg, setPkg] = useState<Record<string, unknown> | null>(null)
  const [files, setFiles] = useState<Record<string, string>>({})
  const [yamlPath, setYamlPath] = useState('o1-objects/object-types.yaml')
  const [yamlText, setYamlText] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const [edit, setEdit] = useState<ElemEdit | null>(null)
  // W3 结构化表单（决策 #8：结构化编辑器默认展开，「高级」= 可折叠原 textarea 原文通道）
  // inputs/pipeline 行态：JSON 不可宽松解析——高级通道编辑成功才回灌行态（失败保留上次有效值，保存严格报错）
  const [inputRows, setInputRows] = useState<unknown[]>([])
  const [stepRows, setStepRows] = useState<unknown[]>([])
  const [advDsl, setAdvDsl] = useState(false)
  const [advInputs, setAdvInputs] = useState(false)
  const [advPipe, setAdvPipe] = useState(false)
  // 高级 JSON 原文通道错误态（清理批-11）：非法/非数组时结构化动作只报错不回写——
  // 用户键入的 textarea 原文不得被旧行态序列化覆盖（值 = 错误键，'' = 正常）
  const [advJsonErr, setAdvJsonErr] = useState<{ inputs: string; pipeline: string }>({ inputs: '', pipeline: '' })
  // skillRefs 逗号输入草稿：逗号/空串归一会吃掉正在输入的分隔符——草稿保原文，结构变更（增删/移动）时清空
  const [skillDraft, setSkillDraft] = useState<Record<number, string>>({})
  // order 逐键输入原文草稿 + 「原为 number」来源标记（清理批-14b / 整改 R3）：
  // 中间态（0. / -）保原文不被 Number 归一吃字；落 number/string 按来源标记判定（不拿已被改写的 row 类型当判据）
  const [orderDraft, setOrderDraft] = useState<Record<number, string>>({})
  const [orderNumSrc, setOrderNumSrc] = useState<Record<number, boolean>>({})
  // YAML 通道默认折叠（「高级：YAML 通道」；backlog.md 只读卡随之折叠）
  const [yamlOpen, setYamlOpen] = useState(false)
  // ③ 元素级认证（P0-3）：人工盖「专家已审」章（digest 绑定内容，编辑即失效）
  // elementId = 表单打开时锁定的盖章目标（防 reload 移位错盖章：下标漂移即拒盖）
  const [certifyFor, setCertifyFor] = useState<{ kind: ElemKind; idx: number; elementId: string; by: string; note: string } | null>(null)
  // ⑧ 元素认证徽章（wire 单点口径：certificationSummary.elements，客户端不自算 digest）
  const [certStates, setCertStates] = useState<Record<string, { id: string; status: string; by?: string; at?: string }>>({})
  const api = apis.remote['ontoModel']
  // 画布状态与动作在 GraphWorkbench（主区视图与右栏 tab 共用；P1 修正）
  const [view, setView] = useState<'canvas' | 'list'>('canvas')
  // D4：清单视图的待审草案可见性——此前只有画布有虚线态与计数，
  // 走清单人审会误以为没有草案（压测 C1 观察）。
  const [pendingDrafts, setPendingDrafts] = useState<Array<Record<string, unknown>>>([])
  const [draftTick, setDraftTick] = useState(0)

  const reload = useCallback(async () => {
    if (!api || !selected) return
    setBusy('load')
    setError('')
    try {
      const p = unwrap<{ pkg: Record<string, unknown> }>(await api.load({ name: selected.name, version: selected.version }))
      setPkg(p.pkg)
      const f = unwrap<{ files: Record<string, string> }>(await api.readSources({ name: selected.name, version: selected.version }))
      setFiles(f.files)
      setDraftTick((n) => n + 1)
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy('')
    }
  }, [apis, selected])

  useEffect(() => {
    void reload()
  }, [reload])

  // 清单视图挂载/切换/包变更时拉取待审草案（画布态由 GraphWorkbench 自取，互不耦合）。
  useEffect(() => {
    const kApi = apis.remote['ontoKnowledge']
    if (view !== 'list' || !selected || !kApi) {
      setPendingDrafts([])
      return
    }
    let alive = true
    void kApi
      .listCandidates({ packageId: selected.name })
      .then((q) => {
        if (!alive) return
        const items = unwrap<{ items: Array<Record<string, unknown>> }>(q).items ?? []
        setPendingDrafts(items.filter((d) => d.status === 'pending'))
      })
      .catch(() => {
        if (alive) setPendingDrafts([])
      })
    return () => {
      alive = false
    }
  }, [apis, view, selected, draftTick])

  // ⑧ 元素认证徽章：包/版本/内容变化（reload 后 pkg 换引用）即拉状态面——盖章后自动翻章
  useEffect(() => {
    if (!api || !selected) {
      setCertStates({})
      return
    }
    let alive = true
    void (async () => {
      try {
        const out = unwrap<{ elements: Array<{ id: string; status: string; by?: string; at?: string }> }>(
          await api.certificationSummary({ name: selected.name, version: selected.version }),
        )
        if (!alive) return
        const map: Record<string, { id: string; status: string; by?: string; at?: string }> = {}
        for (const e of out.elements ?? []) map[e.id] = e
        setCertStates(map)
      } catch {
        // 旧包无认证面 → 徽章缺省不显示（零回归）
        if (alive) setCertStates({})
      }
    })()
    return () => {
      alive = false
    }
  }, [apis, selected, pkg])

  /** ⑧ 元素认证徽章（三态）：certified 带认证人、stale 显式失效带原认证人（回溯是谁审的）、none 显式未认证。 */
  const certBadge = (id: string, key = 'cert'): ReactNode => {
    const st = certStates[id]
    if (st === undefined) return null
    if (st.status === 'certified') return h(Tag, { key, text: `${t('certElCertified')}${st.by ? `·${st.by}` : ''}`, tone: 'ok' })
    if (st.status === 'stale') return h(Tag, { key, text: `${t('certElStale')}${st.by ? `·${st.by}` : ''}`, tone: 'warn' })
    return h(Tag, { key, text: t('certElNone') })
  }

  const savePkg = async (mutate: (p: Record<string, unknown>) => void, label: string): Promise<boolean> => {
    if (!api || !selected || !pkg) return false
    setBusy(label)
    setError('')
    setInfo('')
    try {
      const next = JSON.parse(JSON.stringify(pkg)) as Record<string, unknown>
      mutate(next)
      unwrap(await api.save({ name: selected.name, version: selected.version, pkg: next }))
      await reload()
      setInfo(`✓ ${label}`)
      return true
    } catch (e) {
      setError(errText(e))
      return false
    } finally {
      setBusy('')
    }
  }

  if (!selected) return h('div', { className: 'ow-card' }, h('p', { className: 'ow-note' }, t('none')))
  const model = (pkg ?? {}) as Record<string, Array<Record<string, unknown>>>
  const pkgStatus = String((pkg as { meta?: { status?: string } } | null)?.meta?.status ?? '')
  const readOnly = pkgStatus === 'ISSUED'
  // 与服务端 writeSource 同一守卫口径：..、绝对路径、反斜杠
  const badRelPath = yamlPath.includes('..') || yamlPath.startsWith('/') || yamlPath.includes('\\')

  const objIds = (model['objects'] ?? []).map((o) => String(o['id']))

  /** 打开编辑面（新增/编辑共用）：结构化行态与「高级」折叠一并复位（防上次编辑残留）。 */
  const openEdit = (kind: ElemKind, idx: number, data: Record<string, string>) => {
    setEdit({ kind, idx, data })
    setAdvDsl(false)
    setAdvInputs(false)
    setAdvPipe(false)
    setSkillDraft({})
    const initPipe = jsonArrayRows(data['pipeline'] ?? '[]')
    setInputRows(jsonArrayRows(data['inputs'] ?? '[]'))
    setStepRows(initPipe)
    setOrderDraft({})
    setOrderNumSrc(orderNumSrcOf(initPipe))
    // 存量原文若已非法（YAML 侧引入），开面即置错误态——结构化动作同样只报错不回写
    setAdvJsonErr({ inputs: jsonErrOf(data['inputs'] ?? '[]'), pipeline: jsonErrOf(data['pipeline'] ?? '[]') })
    setInfo('')
    setError('')
  }

  const startAdd = (kind: ElemKind) => {
    if (readOnly) return
    openEdit(kind, -1, emptyFormData(kind, collectAllIds(model)))
  }

  const startEdit = (kind: ElemKind, idx: number) => {
    if (readOnly) return
    const el = (model[kind] ?? [])[idx]
    if (!el) return
    openEdit(kind, idx, toFormData(kind, el))
  }

  const doDelete = async (kind: ElemKind, idx: number) => {
    if (readOnly) return
    const el = (model[kind] ?? [])[idx]
    if (!el) return
    // P1 ②：window.confirm → ConfirmDialog（异步语义保留）；W3 补影响提示（元素 id/name + 校验器把关口径）
    if (!(await confirmDialog({
      message: `${t('confirmDelete')}\n${String(el['id'])}「${String(el['name'])}」\n${t('deleteImpact')}`,
      danger: true,
    }))) return
    void savePkg((p) => {
      const arr = (p[kind] as Array<Record<string, unknown>>) ?? []
      arr.splice(idx, 1)
      p[kind] = arr
    }, 'delete')
  }

  const doSaveEdit = () => {
    if (!edit || readOnly) return
    setError('')
    let el: Record<string, unknown>
    try {
      el = fromFormData(edit.kind, edit.data)
    } catch (e) {
      setError(errText(e))
      return
    }
    if (!el['id'] || !el['name']) {
      setError(t('errIdName'))
      return
    }
    const idx = edit.idx
    // 跨类查重（score/exclusion 共用 RULE-*）；编辑时排除自身原位
    const taken = collectAllIds(model)
    if (idx >= 0) {
      const cur = (model[edit.kind] ?? [])[idx]
      if (cur && String(cur['id']) === String(el['id'])) taken.delete(String(el['id']))
    }
    if (taken.has(String(el['id']))) {
      setError(`${t('errDuplicateId')}: ${String(el['id'])}`)
      return
    }
    void savePkg((p) => {
      const arr = (p[edit.kind] as Array<Record<string, unknown>>) ?? []
      if (idx < 0) {
        arr.push(el)
      } else {
        // 保留 id 不变时原地替换；改 id 已在上方跨类查重；引用闭合交给校验器
        arr[idx] = el
      }
      p[edit.kind] = arr
    }, idx < 0 ? `add ${edit.kind}` : `edit ${edit.kind}`).then((ok) => {
      if (ok) setEdit(null)
    })
  }

  function doCertify() {
    if (!api || !selected || !certifyFor) return
    const el = (model[certifyFor.kind] ?? [])[certifyFor.idx] as Record<string, unknown> | undefined
    const elementId = String(el?.['id'] ?? '')
    // 目标锁定（防 reload 移位错盖章）：当前下标处元素 ≠ 打开表单时锁定的 id → 拒盖并如实报
    if (elementId !== '' && elementId !== certifyFor.elementId) {
      setError(`${t('certifyTargetMoved')}: ${certifyFor.elementId} → ${elementId}`)
      return
    }
    if (elementId === '' || certifyFor.by.trim() === '') return
    setBusy('certify')
    setError('')
    void (async () => {
      try {
        const out = unwrap<{ by: string; at: string; status: string; certified: number; total: number }>(
          await api.certify({
            name: selected.name,
            version: selected.version,
            elementId,
            by: certifyFor.by.trim(),
            ...(certifyFor.note.trim() !== '' ? { note: certifyFor.note.trim() } : {}),
          }),
        )
        setInfo(`${t('certifyDone')}: ${elementId} · ${out.by} · ${t('certTitle')} ${out.certified}/${out.total}`)
        setCertifyFor(null)
        await reload()
      } catch (e) {
        setError(errText(e))
      } finally {
        setBusy('')
      }
    })()
  }

  function elemTable(kind: ElemKind) {
    const arr = (model[kind] ?? []) as Array<Record<string, unknown>>
    const title = t(ELEM_LABEL[kind])
    return h(
      Card,
      { key: kind, title },
      h(
        'div',
        { className: 'ow-row' },
        h(Stat, {}, `${arr.length}`),
        readOnly ? null : h(Button, {
          kind: 'ghost',
          disabled: !!busy,
          onClick: () => startAdd(kind),
        }, `+ ${t('addElement')}`),
      ),
      arr.length === 0
        ? h(EmptyState, { text: t('empty') })
        : h(Table, {
            columns: [
              {
                key: 'id',
                label: 'ID',
                className: 'ow-mono',
                renderer: (_, i) => [String(arr[i]['id']), ' ', certBadge(String(arr[i]['id']), 'cert')],
              },
              { key: 'name', label: t('name'), renderer: (_, i) => String(arr[i]['name']) },
              {
                key: 'kind',
                label: t('kind'),
                className: 'ow-note',
                renderer: (_, i) => {
                  const el = arr[i]
                  if (kind === 'relations') return `${String(el['from'] ?? '?')} → ${String(el['to'] ?? '?')}`
                  if (kind === 'behaviors') return `⚓ ${String(el['anchor'] ?? '?')}`
                  if (kind === 'scoreRules') return `w=${typeof el['weight'] === 'number' ? fmtNum(el['weight'], 3) : String(el['weight'] ?? 0)} ${String(el['expression'] ?? '').slice(0, 30)}`
                  if (kind === 'exclusionRules') return `${String(el['action'] ?? '')} ${String(el['condition'] ?? '').slice(0, 30)}`
                  if (kind === 'skillTemplates') return `Σw=${fmtNum(Math.round(Object.values((el['weights'] as Record<string, number>) ?? {}).reduce((s: number, v) => s + (typeof v === 'number' ? v : 0), 0) * 1e6) / 1e6)}`
                  if (kind === 'scenarios') return String(el['goal'] ?? '').slice(0, 40)
                  if (kind === 'objects') {
                    const attrs = (el['attributes'] as unknown[]) ?? []
                    return `${attrs.length} attrs`
                  }
                  return ''
                },
              },
              {
                key: 'actions',
                label: t('actions'),
                renderer: (_, i) => h('span', { className: 'ow-actions' },
                  readOnly ? null : h(Button, {
                    kind: 'ghost',
                    disabled: !!busy,
                    onClick: () => startEdit(kind, i),
                  }, t('edit')),
                  readOnly ? null : h(Button, {
                    kind: 'ghost',
                    disabled: !!busy,
                    onClick: () => doDelete(kind, i),
                  }, t('delete')),
                  // ③ 元素级认证（P0-3）：人工盖「专家已审」章（配对四面齐：对象/打分/排除/模板）
                  // elementId 打开即锁定（防表单期间 reload 移位错盖章）
                  (kind === 'objects' || kind === 'scoreRules' || kind === 'exclusionRules' || kind === 'skillTemplates')
                    ? h(Button, {
                        kind: 'ghost',
                        disabled: !!busy || readOnly,
                        'data-e2e': 'certify',
                        onClick: () => setCertifyFor({ kind, idx: i, elementId: String(arr[i]?.['id'] ?? ''), by: '', note: '' }),
                      }, t('certifyBtn'))
                    : null,
                ),
              },
            ],
            rows: arr,
            rowKey: (_, i) => String(arr[i]['id']) + i,
          }),
      edit && edit.kind === kind ? elemForm(kind) : null,
      // ③ 盖章小表单：署名（须人工）+ 备注 → wire certify（写盘重派生，防盖章即 DERIVED_DRIFT）
      certifyFor && certifyFor.kind === kind
        ? h('div', { className: 'ow-row', 'data-e2e': 'certify-form' },
            // 表头回显锁定目标（非当前下标——移位后仍如实显示将要盖的元素，配合拒盖闸）
            h('span', { className: 'ow-note' }, `${t('certifyTitle')}: ${certifyFor.elementId}`),
            h(Input, {
               placeholder: t('certifyBy'), 'aria-label': t('certifyBy'), value: certifyFor.by,
              style: { maxWidth: '180px' },
              onChange: (e: { target: { value: string } }) => setCertifyFor({ ...certifyFor, by: e.target.value }),
            }),
            h(Input, {
               placeholder: t('certifyNote'), 'aria-label': t('certifyNote'), value: certifyFor.note,
              style: { maxWidth: '220px' },
              onChange: (e: { target: { value: string } }) => setCertifyFor({ ...certifyFor, note: e.target.value }),
            }),
            h(Button, {
              kind: 'primary',
              disabled: !!busy || certifyFor.by.trim() === ''
                || String(arr[certifyFor.idx]?.['id'] ?? '') !== certifyFor.elementId,
              'data-e2e': 'certify-confirm', onClick: doCertify,
            }, t('certifyConfirm')),
            h(Button, {
              kind: 'ghost', onClick: () => setCertifyFor(null),
            }, t('cancel')),
          )
        : null,
    )
  }

  function elemForm(kind: ElemKind) {
    if (!edit) return null
    const d = edit.data
    const set = (k: string) => (e: { target: { value: string } }) =>
      setEdit({ ...edit!, data: { ...edit!.data, [k]: e.target.value } })
    const textField = (k: string, label: string, ph = '') =>
      h(Field, { label },
        h(Input, {  placeholder: ph, 'aria-label': label, value: d[k] ?? '', onChange: set(k) }))
    const areaField = (k: string, label: string, ph = '', minH = 70) =>
      h(Field, { label },
        h(Textarea, {
           placeholder: ph,
          style: { minHeight: minH }, 'aria-label': label, value: d[k] ?? '', onChange: set(k),
        }))
    const selectField = (k: string, label: string, opts: string[]) =>
      h(Field, { label },
        h(Select, {  'aria-label': label, value: d[k] ?? '', onChange: set(k) },
          ...opts.map((o) => h('option', { key: o, value: o }, o))))

    // ── W3 结构化编辑器（行态为 UI 视图，文本字段仍是唯一真相——保存路径零改） ──

    /** 结构化行写回：行态 + 对应 JSON 文本（inputs/pipeline 共用）。 */
    const writeStruct = (k: 'inputs' | 'pipeline', rows: unknown[]): void => {
      // 清理批-11：高级原文非法/非数组期间，结构化动作只报错不回写——
      // 不得以旧行态序列化覆盖用户键入的 textarea 原文
      const bad = advJsonErr[k]
      if (bad !== '') {
        setError(t(bad))
        return
      }
      if (k === 'inputs') setInputRows(rows)
      else setStepRows(rows)
      setEdit((prev) => (prev ? { ...prev, data: { ...prev.data, [k]: JSON.stringify(rows, null, 2) } } : prev))
    }
    const updStruct = (k: 'inputs' | 'pipeline', rows: unknown[], i: number, patch: Record<string, unknown>): void =>
      writeStruct(k, rows.map((r, j) => (j === i && isRec(r) ? { ...r, ...patch } : r)))
    /** 「高级：JSON」原文通道：原文恒保留（setEdit 先行）；解析成功才回灌行态，失败置错误态仅报错。 */
    const setAdvField = (k: 'inputs' | 'pipeline', raw: string): void => {
      setEdit((prev) => (prev ? { ...prev, data: { ...prev.data, [k]: raw } } : prev))
      if (k === 'pipeline') setSkillDraft({}) // 行态可能整体换血——skillRefs 草稿随之清空防显示/JSON 漂移
      const err = jsonErrOf(raw)
      setAdvJsonErr((prev) => ({ ...prev, [k]: err }))
      if (err !== '') {
        setError(t(err)) // 非法/非数组：报错不回写（行态保留上次有效值）
        return
      }
      const rows = jsonArrayRows(raw)
      if (k === 'inputs') setInputRows(rows)
      else {
        setStepRows(rows)
        // 高级 JSON 全量替换（合法数组）：草稿/来源标记随新行态重置，防显示/JSON 漂移
        setOrderDraft({})
        setOrderNumSrc(orderNumSrcOf(rows))
      }
      setError('')
    }

    /** 属性行编辑器（objects/relations）：行态宽松派生自 DSL 文本，行编辑回写原文通道。 */
    const attrEditor = (ph: string): ReactNode => {
      const rows = parseAttrRows(d['attributes'] ?? '')
      const write = (next: AttrRow[]) =>
        setEdit((prev) => (prev ? { ...prev, data: { ...prev.data, attributes: attrRowsToLines(next) } } : prev))
      const upd = (i: number, patch: Partial<AttrRow>) => write(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)))
      return h(Field, { label: t('attrs') },
        h('div', { className: 'ow-row', style: { flexDirection: 'column', alignItems: 'stretch', gap: 6 } },
          ...rows.map((r, i) => {
            // 清理批-14a：含换行的 name/type——input 呈现不了换行，降级只读 JSON 框
            // （显示 JSON.stringify 原文 + title 全值，不静默清洗；改走「高级：DSL 文本」通道）
            const nameNl = /[\r\n]/.test(r.name)
            const typeNl = /[\r\n]/.test(r.type)
            return h('div', { key: i, className: 'ow-row', style: { gap: 6, alignItems: 'center' } },
              h(Input, {
                placeholder: t('attrName'), 'aria-label': `${t('attrName')} #${i + 1}`,
                value: nameNl ? JSON.stringify(r.name) : r.name,
                ...(nameNl ? { readOnly: true, title: r.name } : {}),
                style: { flex: '1 1 120px', minWidth: 90 },
                onChange: (e: { target: { value: string } }) => upd(i, { name: e.target.value }),
              }),
              h(Input, {
                placeholder: t('kind'), 'aria-label': `${t('kind')} #${i + 1}`,
                value: typeNl ? JSON.stringify(r.type) : r.type,
                ...(typeNl ? { readOnly: true, title: r.type } : {}),
                style: { flex: '0 1 100px', maxWidth: 130 },
                onChange: (e: { target: { value: string } }) => upd(i, { type: e.target.value }),
              }),
              h(Input, {
                className: 'ow-mono', placeholder: t('attrExtra'), 'aria-label': `${t('attrExtra')} #${i + 1}`, value: r.extra, style: { flex: '1 1 160px' },
                onChange: (e: { target: { value: string } }) => upd(i, { extra: e.target.value }),
              }),
              h(Button, { kind: 'ghost', disabled: !!busy, onClick: () => write(rows.filter((_, j) => j !== i)) }, t('delete')),
            )
          }),
          rows.length === 0 ? h('span', { className: 'ow-note' }, t('empty')) : null,
          h('div', { className: 'ow-row' },
            h(Button, {
              kind: 'ghost', disabled: !!busy,
              onClick: () => write([...rows, { name: '', type: 'string', extra: '' }]),
            }, `+ ${t('attrAdd')}`),
            h(Button, { kind: 'ghost', 'aria-expanded': advDsl, onClick: () => setAdvDsl((v) => !v) }, `${advDsl ? '▾' : '▸'} ${t('advDsl')}`),
          ),
          // 「高级：DSL 文本」折叠：原 textarea 原文通道（同一字符串，双通道永不漂移）
          advDsl ? areaField('attributes', t('attrs'), ph) : null,
        ),
      )
    }

    /** inputs 行编辑器：[name, type, required] + 高级 JSON 折叠。 */
    const inputsEditor = (): ReactNode => {
      const rows = inputRows
      return h(Field, { label: t('inputs') },
        h('div', { className: 'ow-row', style: { flexDirection: 'column', alignItems: 'stretch', gap: 6 } },
          ...rows.map((row, i) =>
            isRec(row)
              ? h('div', { key: i, className: 'ow-row', style: { gap: 6, alignItems: 'center' } },
                  h(Input, {
                    placeholder: t('inputName'), 'aria-label': `${t('inputName')} #${i + 1}`, value: String(row['name'] ?? ''), style: { flex: '1 1 140px' },
                    onChange: (e: { target: { value: string } }) => updStruct('inputs', rows, i, { name: e.target.value }),
                  }),
                  h(Input, {
                    placeholder: t('kind'), 'aria-label': `${t('kind')} #${i + 1}`, value: String(row['type'] ?? ''), style: { flex: '0 1 110px', maxWidth: 130 },
                    onChange: (e: { target: { value: string } }) => updStruct('inputs', rows, i, { type: e.target.value }),
                  }),
                  h('label', { className: 'ow-note', style: { display: 'inline-flex', gap: 4, alignItems: 'center' } },
                    h(Checkbox, {
                      checked: row['required'] === true,
                      title: t('required'),
                      onChange: (v: boolean) => updStruct('inputs', rows, i, { required: v }),
                    }),
                    t('required')),
                  h(Button, { kind: 'ghost', disabled: !!busy, onClick: () => writeStruct('inputs', rows.filter((_, j) => j !== i)) }, t('delete')),
                )
              : h('div', { key: i, className: 'ow-row' },
                  h('span', { className: 'ow-mono ow-note' }, JSON.stringify(row)),
                  h(Button, { kind: 'ghost', disabled: !!busy, onClick: () => writeStruct('inputs', rows.filter((_, j) => j !== i)) }, t('delete'))),
          ),
          rows.length === 0 ? h('span', { className: 'ow-note' }, t('empty')) : null,
          h('div', { className: 'ow-row' },
            h(Button, {
              kind: 'ghost', disabled: !!busy,
              onClick: () => writeStruct('inputs', [...rows, { name: '', type: 'string', required: false }]),
            }, `+ ${t('inputAdd')}`),
            h(Button, { kind: 'ghost', 'aria-expanded': advInputs, onClick: () => setAdvInputs((v) => !v) }, `${advInputs ? '▾' : '▸'} ${t('advJson')}`),
          ),
          advInputs
            ? h(Textarea, {
                style: { minHeight: 70 }, value: d['inputs'] ?? '',
                onChange: (e: { target: { value: string } }) => setAdvField('inputs', e.target.value),
              })
            : null,
        ),
      )
    }

    /** pipeline 步骤卡片：stepId / stepType（datalist）/ order / skillRefs 逗号 + 增删/上下移 + 高级 JSON 折叠。 */
    const pipeEditor = (): ReactNode => {
      const rows = stepRows
      const stepTypes = ['DATA_INGEST', 'BEHAVIOR_CALL', 'RULE_EVALUATE', 'SKILL_RUN', 'AUDIT_CHECK', 'HUMAN_REVIEW']
      const structural = (fn: () => unknown[]) => {
        // 高级原文非法/非数组期间结构动作只报错不回写（不得清空草稿/标记漂移显示）
        if (advJsonErr.pipeline !== '') {
          setError(t(advJsonErr.pipeline))
          return
        }
        const next = fn()
        setSkillDraft({})
        setOrderDraft({})
        setOrderNumSrc(orderNumSrcOf(next))
        writeStruct('pipeline', next)
      }
      return h(Field, { label: t('pipeline') },
        h('div', { className: 'ow-row', style: { flexDirection: 'column', alignItems: 'stretch', gap: 6 } },
          h('datalist', { id: 'ow-step-types' }, ...stepTypes.map((v) => h('option', { key: v, value: v }))),
          ...rows.map((row, i) =>
            isRec(row)
              ? h('div', { key: i, className: 'ow-card', style: { padding: 8, display: 'flex', flexDirection: 'column', gap: 6 } },
                  h('div', { className: 'ow-row', style: { gap: 6, alignItems: 'center' } },
                    h('b', { className: 'ow-note' }, `#${i + 1}`),
                    h(Input, {
                      placeholder: t('stepId'), 'aria-label': `${t('stepId')} #${i + 1}`, value: String(row['stepId'] ?? ''), style: { flex: '1 1 110px' },
                      onChange: (e: { target: { value: string } }) => updStruct('pipeline', rows, i, { stepId: e.target.value }),
                    }),
                    h(Input, {
                      placeholder: t('stepType'), 'aria-label': `${t('stepType')} #${i + 1}`, list: 'ow-step-types', value: String(row['stepType'] ?? ''), style: { flex: '1 1 130px' },
                      onChange: (e: { target: { value: string } }) => updStruct('pipeline', rows, i, { stepType: e.target.value }),
                    }),
                  ),
                  h('div', { className: 'ow-row', style: { gap: 6, alignItems: 'center' } },
                    h(Input, {
                      placeholder: t('stepOrder'), 'aria-label': `${t('stepOrder')} #${i + 1}`,
                      value: orderDraft[i] ?? (row['order'] === undefined || row['order'] === null ? '' : String(row['order'])),
                      style: { flex: '0 1 130px' },
                      onChange: (e: { target: { value: string } }) => {
                        const v = e.target.value
                        setOrderDraft((p) => ({ ...p, [i]: v }))
                        const next = { ...row }
                        // 清理批-14b / 整改 R3：落 number/string 只看「原为 number」来源标记（orderNumSrc），
                        // 不拿已被中间态改写的 row.order 类型当判据
                        const val = orderInputValue(v, orderNumSrc[i] === true)
                        if (val === undefined) delete next['order']
                        else next['order'] = val
                        writeStruct('pipeline', rows.map((r, j) => (j === i ? next : r)))
                      },
                    }),
                    h(Input, {
                      placeholder: t('skillRefs'), 'aria-label': `${t('skillRefs')} #${i + 1}`,
                      value: skillDraft[i] ?? (Array.isArray(row['skillRefs']) ? (row['skillRefs'] as unknown[]).map(String).join(', ') : ''),
                      style: { flex: '1 1 180px' },
                      onChange: (e: { target: { value: string } }) => {
                        const v = e.target.value
                        setSkillDraft((p) => ({ ...p, [i]: v }))
                        const parts = v.split(/[,，]+/).map((s) => s.trim()).filter((s) => s !== '')
                        const next = { ...row }
                        if (parts.length === 0) delete next['skillRefs']
                        else next['skillRefs'] = parts
                        writeStruct('pipeline', rows.map((r, j) => (j === i ? next : r)))
                      },
                    }),
                    h(Button, {
                      kind: 'ghost', disabled: !!busy || i === 0, title: t('stepUp'), 'aria-label': t('stepUp'),
                      onClick: () => structural(() => { const n = [...rows]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; return n }),
                    }, '↑'),
                    h(Button, {
                      kind: 'ghost', disabled: !!busy || i === rows.length - 1, title: t('stepDown'), 'aria-label': t('stepDown'),
                      onClick: () => structural(() => { const n = [...rows]; [n[i], n[i + 1]] = [n[i + 1], n[i]]; return n }),
                    }, '↓'),
                    h(Button, {
                      kind: 'ghost', disabled: !!busy, title: t('delete'),
                      onClick: () => structural(() => rows.filter((_, j) => j !== i)),
                    }, t('delete')),
                  ),
                )
              : h('div', { key: i, className: 'ow-row' },
                  h('span', { className: 'ow-mono ow-note' }, JSON.stringify(row)),
                  h(Button, {
                    kind: 'ghost', disabled: !!busy,
                    onClick: () => structural(() => rows.filter((_, j) => j !== i)),
                  }, t('delete'))),
          ),
          rows.length === 0 ? h('span', { className: 'ow-note' }, t('empty')) : null,
          h('div', { className: 'ow-row' },
            h(Button, {
              kind: 'ghost', disabled: !!busy,
              onClick: () => structural(() => [...rows, { stepId: '', stepType: '' }]),
            }, `+ ${t('stepAdd')}`),
            h(Button, { kind: 'ghost', 'aria-expanded': advPipe, onClick: () => setAdvPipe((v) => !v) }, `${advPipe ? '▾' : '▸'} ${t('advJson')}`),
          ),
          advPipe
            ? h(Textarea, {
                style: { minHeight: 90 }, value: d['pipeline'] ?? '',
                onChange: (e: { target: { value: string } }) => setAdvField('pipeline', e.target.value),
              })
            : null,
        ),
      )
    }

    const isEdit = edit!.idx >= 0
    const children: ReactNode[] = [
      h('div', { className: 'ow-row' },
        h(Tag, { text: isEdit ? t('edit') : t('addElement'), tone: 'warn' }),
        h('span', { className: 'ow-note' }, t(ELEM_LABEL[kind])),
      ),
      h(Field, { label: 'ID' },
        h(Input, {  'aria-label': 'ID', value: d['id'] ?? '', onChange: set('id'), disabled: false })),
      textField('name', t('name')),
    ]

    // lineage 显式声明（P2 版本 diff 配对，配对面：对象/打分/排除/模板）：fork/改名留痕入口
    if (kind === 'objects' || kind === 'scoreRules' || kind === 'exclusionRules' || kind === 'skillTemplates') {
      children.push(textField('lineageOf', t('lineageOf'), 'OBJ-OLD-CUSTOMER'))
    }

    if (kind === 'objects') {
      children.push(textField('idRule', t('idRule'), '<bank_code>:<acct_no>'))
      children.push(attrEditor('acctType:enum\nopenDate:date'))
      children.push(areaField('lifecycle', t('lifecycle'), 'active\nclosed', 50))
      children.push(areaField('description', t('info'), '', 50))
    } else if (kind === 'relations') {
      children.push(selectField('from', t('from'), ['', ...objIds]))
      children.push(selectField('to', t('to'), ['', ...objIds]))
      children.push(attrEditor('relKind:enum'))
      children.push(areaField('description', t('info'), '', 50))
    } else if (kind === 'behaviors') {
      children.push(selectField('anchor', t('anchor'), ['', ...objIds]))
      children.push(areaField('relations', t('behaviorRelations'), 'REL-GEN-1'))
      children.push(areaField('states', t('states'), 'init\nactive\nclosed', 50))
      children.push(textField('trigger', t('trigger')))
      children.push(areaField('description', t('info'), '', 50))
    } else if (kind === 'scoreRules') {
      children.push(h(Field, { label: t('weight') },
        h(Input, {  'aria-label': t('weight'), style: { maxWidth: 110 }, value: d['weight'] ?? '', onChange: set('weight') })))
      children.push(textField('expression', t('expression'), 'min(1, inboundCount/10)'))
      children.push(h(Field, { label: t('threshold') },
        h(Input, {  'aria-label': t('threshold'), style: { maxWidth: 110 }, value: d['threshold'] ?? '', onChange: set('threshold') })))
      children.push(areaField('evidenceTemplate', t('evidence'), t('phEvidenceTemplate'), 50))
      children.push(areaField('description', t('info'), '', 50))
    } else if (kind === 'exclusionRules') {
      children.push(selectField('action', t('ruleAction'), ['drop', 'downweight']))
      children.push(h(Field, { label: t('factor') },
        h(Input, {  'aria-label': t('factor'), style: { maxWidth: 110 }, value: d['factor'] ?? '', onChange: set('factor') })))
      children.push(textField('condition', t('condition'), "tag == 'salary'"))
      children.push(areaField('description', t('info'), '', 50))
    } else if (kind === 'skillTemplates') {
      children.push(areaField('weights', t('weights'), 'RULE-TST-S1: 0.6\nRULE-TST-S2: 0.4', 50))
      children.push(areaField('steps', t('steps'), t('phSteps'), 50))
      children.push(areaField('outputTemplate', t('outputTemplate'), t('phOutputTemplate'), 50))
      children.push(areaField('description', t('info'), '', 50))
    } else if (kind === 'scenarios') {
      children.push(areaField('goal', t('goal'), t('phGoal'), 50))
      children.push(areaField('boundary', t('boundary'), t('phBoundary'), 50))
      children.push(inputsEditor())
      children.push(areaField('outputs', t('outputs'), 'candidateId\nriskScore', 50))
      children.push(areaField('mustInclude', t('mustInclude'), 'candidateList\nriskScore\nevidenceChains\npendingChecks', 60))
      children.push(areaField('forbiddenPhrases', t('forbiddenList'), '认定洗钱\n确定为地下钱庄', 60))
      children.push(selectField('reviewRequired', t('reviewRequired'), ['yes', 'no']))
      children.push(h(Field, { label: t('reviewGate') + ' ≤' },
        h(Input, {  'aria-label': t('reviewGate'), style: { maxWidth: 110 }, value: d['reviewThreshold'] ?? '', onChange: set('reviewThreshold') })))
      children.push(areaField('auditChecks', t('auditChecks'), 'O1_CLOSED\nO2_CLOSED\nO3_CLOSED', 50))
      // pipeline：结构化步骤卡片（W3）+ 只读可视化；高级 JSON 折叠保留原文通道
      children.push(pipeEditor())
      // 清理批-11 / 整改 R2：非法 JSON 或非数组（如 {}）安全降级 []——只读可视化不崩，
      // 错误态由 advJsonErr/ErrorBanner 呈现，高级原文保留可修正；仅对象行入可视化
      const pipeSteps = jsonArrayRows(d['pipeline'] ?? '[]').filter(isRec) as Array<{ stepId?: string; stepType?: string; order?: string; skillRefs?: string[] }>
      children.push(
        h(Field, { label: t('pipelineViz') },
          h('div', { className: 'ow-diff', style: { flex: 1 } },
            h(PipelineView, { steps: pipeSteps, emptyText: t('emptyPipeline') }))),
      )
    }

    children.push(
      h('div', { className: 'ow-row' },
        h(Button, {
          kind: 'default',
          disabled: !!busy,
          onClick: doSaveEdit,
        }, busy ? t('busy') : t('save')),
        h(Button, {
          kind: 'ghost',
          onClick: () => { setEdit(null); setError(''); setInfo('') },
        }, t('cancel')),
      ),
    )
    return h('div', { className: 'ow-form' }, ...children)
  }

  if (view === 'canvas') {
    return h(
      'div',
      { className: 'ow-main canvas', style: { height: '100%' } },
      h(ErrorBanner, { text: error }),
      h(OkBanner, { text: info }),
      // W3 ISSUED 只读说明：顶部固定 InlineAlert，点名被禁用的入口（替代原单行 note）
      readOnly
        ? h(InlineAlert, { tone: 'warn' },
            h('b', {}, t('issuedRoTitle')),
            h('span', {}, ` — ${t('issuedRoBody')}`),
          )
        : null,
      h(GraphWorkbench, { key: 'gw', t, apis, selected, onChanged: reload, onListView: () => setView('list') }),
    )
  }

  return h(
    'div',
    { className: 'ow-card' },
    h('h3', { className: 'ow-h2' }, t('tabModel')),
    h('div', { className: 'ow-row' },
      h(Loading, { text: busy === 'load' ? t('loading') : '' }),
      busy && busy !== 'load' ? h('span', { className: 'ow-loading' }, `${t('busy')} (${busy})`) : null,
    ),
    h(ErrorBanner, { text: error }),
    h(OkBanner, { text: info }),
    // W3 ISSUED 只读说明：顶部固定 InlineAlert（替代原单行 note）
    readOnly
      ? h(InlineAlert, { tone: 'warn' },
          h('b', {}, t('issuedRoTitle')),
          h('span', {}, ` — ${t('issuedRoBody')}`),
        )
      : null,
    h(
      'div',
      { className: 'ow-row' },
      h(Stat, {}, `${t('objects')} ${(model['objects'] ?? []).length}`),
      h(Stat, {}, `${t('relations')} ${(model['relations'] ?? []).length}`),
      h(Stat, {}, `${t('dictionaries')} ${(model['dictionaries'] ?? []).length}`),
      h(Stat, {}, `${t('behaviors')} ${(model['behaviors'] ?? []).length}`),
      h(Stat, {}, `${t('scoreRules')} ${(model['scoreRules'] ?? []).length}`),
      h(Stat, {}, `${t('exclusionRules')} ${(model['exclusionRules'] ?? []).length}`),
      h(Stat, {}, `${t('skillTemplates')} ${(model['skillTemplates'] ?? []).length}`),
      h(Stat, {}, `${t('scenarios')} ${(model['scenarios'] ?? []).length}`),
    ),
    h(
      'div',
      { className: 'ogc-toolbar', style: { marginTop: 10 } },
      h(Button, {
        kind: 'ghost',
        onClick: () => setView('canvas'),
      }, t('canvasView')),
      h(Button, {
        kind: 'default',
        onClick: () => setView('list'),
      }, t('listView')),
    ),
    // list branch only below (canvas returned above)
    h(
      'div',
      { key: 'pending-drafts', className: 'ow-row', style: { flexDirection: 'column', alignItems: 'stretch', gap: 4, marginBottom: 8 } },
      h('b', { className: 'ow-note' }, `${t('draftCount')}：${pendingDrafts.length}`),
      h('span', { className: 'ow-note' }, t('draftHint')),
      ...pendingDrafts.slice(0, 40).map((d, i) =>
        h(
          'div',
          { key: `pd-${i}`, className: 'ow-note' },
          `${String(d.name ?? d.id ?? '')} · ${String(d.targetKind ?? '')} · ${String(d.layer ?? '')} · conf ${String(d.confidence ?? '')}${d.conclusionLike === true ? ' · ' + t('draftConclusionLike') : ''}${typeof (d.provenance as { runId?: string } | undefined)?.runId === 'string' ? ` · run:${(d.provenance as { runId: string }).runId}` : ''}`,
        )),
      pendingDrafts.length > 40
        ? h('span', { className: 'ow-note' }, `… +${pendingDrafts.length - 40}`)
        : null,
    ),
    ...(['objects', 'relations', 'behaviors', 'scoreRules', 'exclusionRules', 'skillTemplates', 'scenarios'] as ElemKind[]).map(elemTable),
    // W3 YAML 通道默认折叠（「高级：YAML 通道」；backlog.md 只读卡随之折叠）——通道行为零改
    h(
      'div',
      { className: 'ow-row', style: { marginTop: 10 } },
      h(Button, {
        kind: 'ghost', 'aria-expanded': yamlOpen,
        onClick: () => setYamlOpen((v) => !v),
      }, `${yamlOpen ? '▾' : '▸'} ${t('advYaml')}`),
    ),
    ...(yamlOpen
      ? [
          h(
            Card,
            { key: 'yaml', title: t('yamlImport') },
            h('p', { className: 'ow-note' }, t('yamlNewHint')),
            h(
              Row,
              null,
              h(Input, {

                list: 'ow-yaml-files', 'aria-label': t('yamlPath'),
                placeholder: t('yamlPath'),
                value: yamlPath,
                onChange: (e: { target: { value: string } }) => {
                  setYamlPath(e.target.value)
                  if (files[e.target.value] !== undefined) setYamlText(files[e.target.value])
                },
              }),
              h('datalist', { id: 'ow-yaml-files' },
                ...Object.keys(files).map((k) => h('option', { key: k, value: k }))),
              h(Button, { kind: 'ghost', onClick: () => setYamlText(files[yamlPath] ?? '') }, t('refresh')),
            ),
            h(Textarea, {

              'aria-label': t('yamlImport'), value: yamlText,
              onChange: (e: { target: { value: string } }) => setYamlText(e.target.value),
            }),
            h(Button,
              {
                kind: 'default',
                disabled: !!busy || readOnly || !yamlPath.trim() || badRelPath,
                title: readOnly
                  ? t('issuedReadonly')
                  : badRelPath
                    ? t('illegalRelPath')
                    : undefined,
                onClick: () =>
                  void (async () => {
                    if (!api || !selected || readOnly) return
                    setBusy('yaml')
                    setError('')
                    setInfo('')
                    try {
                      unwrap(await api.writeSource({ name: selected.name, version: selected.version, relPath: yamlPath, text: yamlText }))
                      await reload()
                      setInfo(`✓ ${t('yamlWrite')}: ${yamlPath}`)
                    } catch (e) {
                      setError(errText(e))
                    } finally {
                      setBusy('')
                    }
                  })(),
              },
              busy === 'yaml' ? t('busy') : t('yamlWrite'),
            ),
          ),
        ]
      : []),
    // P-2：包根 backlog.md（附属文件）只读展示——读面由 exportVersion 携带（随 YAML 通道折叠）
    ...(yamlOpen && files['backlog.md']
      ? [
          h(
            Card,
            { key: 'backlog', title: t('backlogTitle') },
            h('pre', {
              className: 'ow-note',
              style: { whiteSpace: 'pre-wrap', margin: 0, maxHeight: 200, overflow: 'auto' },
            }, files['backlog.md']),
            h('p', { className: 'ow-note' }, t('backlogHint')),
          ),
        ]
      : []),
  )
}
