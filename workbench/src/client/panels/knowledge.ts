import { h, useState, useEffect, useCallback, useMemo, useRef, Fragment } from '../react'
import type { ReactNode } from '../types'
import type { Ctx } from '../types'
import { Tag, Row, Card, ErrorBanner, OkBanner, Loading, Field, PipelineView, Button, Input, Select, Textarea, Table, Tabs, Steps } from '../ui'
import { unwrap, errText, fmt } from '../helpers'
import { C } from '../../ui-kit/tokens'

/* ═══════════════════════════════════════════════════════════════
 * 知识库 —— 批量上传 / 解析报告 / 草案编辑 / diff 预览 / merge
 * ═══════════════════════════════════════════════════════════════ */

type PayloadKind = 'scalar' | 'json'
type PayloadEditRow = {
  rid: number
  key: string
  kind: PayloadKind
  text: string
  /** 类型/无损基准（当前文本未改时按 baseValue 原样回传；标量改写按 baseValue 类型解析） */
  hasBase: boolean
  baseKind: PayloadKind
  baseText: string
  baseValue: unknown
  /** 原候选快照（dirty 判定与 name 同步语义用）；高级 JSON 重载时保留最初候选快照 */
  orig: boolean
  origKey: string
  origKind: PayloadKind
  origText: string
  origValue: unknown
}

/** payload 值 → 行编辑初值（对象/数组走 JSON 文本框；标量走文本输入）。 */
function valueText(value: unknown): { kind: PayloadKind; text: string } {
  const isJson = value !== null && typeof value === 'object'
  return {
    kind: isJson ? 'json' : 'scalar',
    text: isJson ? JSON.stringify(value, null, 2) : value === null ? 'null' : String(value),
  }
}

/** 行集合签名（键 + 形态 + 文本）：用于判断 payload 是否被编辑（未编辑则 patch 不带 payload，让服务端 name 同步语义生效）。 */
function payloadRowsSig(rows: PayloadEditRow[]): string {
  return rows.map((r) => `${r.key}\u0001${r.kind}\u0001${r.text}`).join('\u0002')
}

const SOURCE_TYPE_LABEL_KEY: Record<string, string> = {
  LEGACY_SYS: 'srcLegacySys',
  CASE_SAMPLE: 'srcCaseSample',
  POLICY: 'srcPolicy',
  SCHEMA_API: 'srcSchemaApi',
  WORK_ORDER: 'srcWorkOrder',
  CONVERSATION: 'srcConversation',
  DOCUMENT: 'srcDocument',
}
function sourceTypeLabel(t: (k: string) => string, v: string): string {
  const key = SOURCE_TYPE_LABEL_KEY[v]
  return key === undefined ? v : t(key)
}
function parseStatusLabel(t: (k: string) => string, v: string): string {
  const key = v === 'uploaded' ? 'kbParseUploaded' : v === 'parsed' ? 'kbParseParsed' : (v === 'error' || v === 'failed') ? 'kbParseError' : undefined
  return key === undefined ? v : t(key)
}

export function KnowledgePanel(props: {
  t: (k: string) => string
  apis: Ctx
  selected: { name: string; version: string } | null
  /** 零概念上手环（P2）：选中草案 → 试算（切运行面板带 trialDraftIds）。 */
  onTrial?: (draftIds: string[]) => void
}) {
  const { t, apis, selected } = props
  const [sources, setSources] = useState<Array<{ id: string; name: string; sourceType: string; parseStatus: string }>>([])
  const [queue, setQueue] = useState<Array<Record<string, unknown>>>([])
  const [sourceType, setSourceType] = useState('LEGACY_SYS')
  const [sourceName, setSourceName] = useState('')
  const [content, setContent] = useState('')
  const [batchFiles, setBatchFiles] = useState<File[]>([])
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  const [parseReports, setParseReports] = useState<Record<string, string>>({})
  const [editId, setEditId] = useState('')
  const [editText, setEditText] = useState('')
  const [preview, setPreview] = useState<Array<Record<string, unknown>> | null>(null)
  const [previewFor, setPreviewFor] = useState('')
  const [mergeId, setMergeId] = useState('')
  const [mergeInto, setMergeInto] = useState('')
  const [elementNames, setElementNames] = useState<string[]>([])
  // P2 批五 W5：解析策略（按行）、结构化草案编辑、队列状态分组、预览 JSON 折叠
  const [parseUseApi, setParseUseApi] = useState<Record<string, boolean>>({})
  const [editName, setEditName] = useState('')
  const [editRationale, setEditRationale] = useState('')
  const [editConfidence, setEditConfidence] = useState('')
  const [editRows, setEditRows] = useState<PayloadEditRow[]>([])
  const [editOrig, setEditOrig] = useState<{ name: string; rationale?: string; payload: Record<string, unknown>; rowsSig: string } | null>(null)
  // W5 整改：镜像行（payload.name 原值 === 旧 name 且未被显式编辑）的 rid——顶层改名/高级 JSON 往返后仍随顶层 name 同步
  const [mirrorRid, setMirrorRid] = useState<number | null>(null)
  const [editAdvOpen, setEditAdvOpen] = useState(false)
  const rowRid = useRef(0)
  const [queueTab, setQueueTab] = useState('all')
  const [openPre, setOpenPre] = useState<Record<string, boolean>>({})
  // W5 整改：已加载门闩（按 packageId 记录；两拉取都成功才置位，切包即失效/失败保持未加载）
  const [loadedPkg, setLoadedPkg] = useState<string | null>(null)
  const api = apis.remote['ontoKnowledge']
  const modelApi = apis.remote['ontoModel']

  const packageId = selected ? selected.name : ''
  // loaded 门闩（派生）：仅当两拉取都成功且仍属当前包时为 true——切包（packageId 变化）自然复位、失败为 null
  const loaded = loadedPkg !== null && loadedPkg === packageId

  const reload = useCallback(async () => {
    if (!api || !packageId) return
    // 不在这里清 error：act/物化可能刚写入 skipped 提示，reload 成功路径不得吞掉
    try {
      const s = unwrap<{ sources: Array<{ id: string; name: string; sourceType: string; parseStatus: string }> }>(
        await api.listSources({ packageId }),
      )
      setSources(s.sources)
      const q = unwrap<{ items: Array<Record<string, unknown>> }>(await api.listCandidates({ packageId }))
      setQueue(q.items)
      setLoadedPkg(packageId)
    } catch (e) {
      setLoadedPkg(null)
      setError(errText(e))
    }
  }, [apis, packageId])

  useEffect(() => {
    void reload()
  }, [reload])

  // merge 目标：当前包已有元素名（对象/规则/场景…）
  useEffect(() => {
    if (!modelApi || !selected) return
    void (async () => {
      try {
        const p = unwrap<{ pkg: Record<string, unknown> }>(
          await modelApi.load({ name: selected.name, version: selected.version }),
        )
        const pkg = p.pkg as Record<string, Array<{ name?: string; id?: string }>>
        const names: string[] = []
        for (const key of ['objects', 'relations', 'behaviors', 'scoreRules', 'exclusionRules', 'scenarios', 'dictionaries', 'skillTemplates']) {
          for (const el of pkg[key] ?? []) {
            if (el.name) names.push(el.name)
            else if (el.id) names.push(el.id)
          }
        }
        setElementNames(names)
      } catch {
        /* 模型加载失败不阻塞人审；merge 目标退化为手输（提示可见，不吞） */
        setInfo(t('mergeFallback'))
      }
    })()
  }, [apis, selected])

  const act = async (label: string, fn: () => Promise<void>) => {
    setBusy(label)
    setError('')
    setInfo('')
    try {
      await fn()
      await reload()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy('')
    }
  }

  const formatReport = (r: { received: number; accepted: number; idempotentSkipped: number; invalidDropped: number; engine: string }): string =>
    `${t('parseReport')}: ${t('received')}=${r.received} ${t('accepted')}=${r.accepted} ` +
    `${t('idemSkip')}=${r.idempotentSkipped} ${t('invalidDrop')}=${r.invalidDropped} ${t('engine')}=${r.engine}`

  const doBatchUpload = async () => {
    if (!selected || batchFiles.length === 0) return
    setError('')
    const items: Array<{ sourceType: string; name: string; content: string }> = []
    try {
      for (const f of batchFiles) {
        items.push({ sourceType, name: f.name, content: await f.text() })
      }
    } catch (e) {
      setError(errText(e))
      return
    }
    await act('batchUpload', async () => {
      const r = unwrap<{ sources: unknown[]; skipped: number; invalid: number }>(
        await api!.uploadSources({ packageId: selected!.name, items: items as never }),
      )
      setBatchFiles([])
      setInfo(`${t('batchUpload')}: ${t('accepted')}=${r.sources.length} ${t('idemSkip')}=${r.skipped} ${t('invalidDrop')}=${r.invalid}`)
    })
  }

  const startEditDraft = (c: Record<string, unknown>) => {
    const rawPayload = c['payload']
    const payload = rawPayload !== null && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
      ? (rawPayload as Record<string, unknown>)
      : {}
    const firstName = String(c['name'] ?? '')
    // 镜像判定（对齐 core updateCandidate）：原 payload.name === 旧 name → 该行是自动同步镜像，记 rid；
    // 未显式改动该行时 payload.name 跟随最终顶层 name（含往返高级 JSON / 改回原名）
    let nextMirror: number | null = null
    const rows: PayloadEditRow[] = Object.entries(payload).map(([key, value]) => {
      const vt = valueText(value)
      const rid = ++rowRid.current
      if (key === 'name' && Object.prototype.hasOwnProperty.call(payload, 'name') && payload['name'] === firstName) {
        nextMirror = rid
      }
      return {
        rid,
        key,
        kind: vt.kind,
        text: vt.text,
        hasBase: true,
        baseKind: vt.kind,
        baseText: vt.text,
        baseValue: value,
        orig: true,
        origKey: key,
        origKind: vt.kind,
        origText: vt.text,
        origValue: value,
      }
    })
    const firstRationale = typeof c['rationale'] === 'string' ? c['rationale'] : undefined
    const firstConfidence = String(c['confidence'] ?? '')
    setEditId(String(c['id']))
    setEditName(firstName)
    setEditRationale(firstRationale ?? '')
    setEditConfidence(firstConfidence)
    setEditRows(rows)
    setMirrorRid(nextMirror)
    setEditOrig({ name: firstName, rationale: firstRationale, payload, rowsSig: payloadRowsSig(rows) })
    setEditAdvOpen(false)
    setEditText(JSON.stringify({
      name: c['name'],
      payload: c['payload'],
      rationale: c['rationale'],
      confidence: c['confidence'],
    }, null, 2))
    setError('')
  }

  type EditPatch = { name?: string; payload?: Record<string, unknown>; rationale?: string; confidence?: number }
  type EditBuild =
    | { ok: true; patch: EditPatch; full: { name: string; payload: Record<string, unknown>; rationale: string; confidence: number } }
    | { ok: false; message: string }

  /** 结构化字段 → updateCandidate patch（对齐 core updateCandidate 语义：payload 整块替换；name 只在
   *  payload 未显式带 name 键且原 payload.name === 旧 name 时同步；未改的嵌套字段按原值原样回传）。 */
  const buildStructuredEdit = (): EditBuild => {
    const orig = editOrig
    const confText = editConfidence.trim()
    const conf = Number(confText)
    if (confText === '' || !Number.isFinite(conf) || conf < 0 || conf > 1) {
      return { ok: false, message: t('kbErrConfidence') }
    }
    // Object.create(null)：新键名如 __proto__ 也能作为普通自有属性落地（不触发原型 setter 丢失）
    const payload: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const row of editRows) {
      const key = row.key.trim()
      if (key === '' || Object.prototype.hasOwnProperty.call(payload, key)) {
        return { ok: false, message: t('kbErrPayloadKey') }
      }
      const sameAsBase = row.hasBase && row.kind === row.baseKind && row.text === row.baseText
      let val: unknown
      if (row.kind === 'json') {
        if (sameAsBase) {
          val = row.baseValue
        } else {
          let parsed: unknown
          try {
            parsed = JSON.parse(row.text)
          } catch (e) {
            return { ok: false, message: `${t('errInvalidJson')}: ${errText(e)}` }
          }
          if (parsed === null || typeof parsed !== 'object') return { ok: false, message: t('kbErrJsonObject') }
          val = parsed
        }
      } else if (sameAsBase) {
        val = row.baseValue
      } else if (row.hasBase && row.baseKind === 'scalar') {
        const ov = row.baseValue
        if (typeof ov === 'number') {
          const s = row.text.trim()
          const n = Number(s)
          if (s === '' || !Number.isFinite(n)) return { ok: false, message: t('errFinite') }
          val = n
        } else if (typeof ov === 'boolean') {
          const s = row.text.trim()
          if (s === 'true') val = true
          else if (s === 'false') val = false
          else return { ok: false, message: t('kbErrScalar') }
        } else if (ov === null) {
          val = row.text.trim() === 'null' ? null : row.text
        } else {
          val = row.text
        }
      } else {
        // 结构化新行：JSON 字面量启发式（true/false/null/数字），否则按字符串
        const s = row.text.trim()
        if (s === 'true') val = true
        else if (s === 'false') val = false
        else if (s === 'null') val = null
        else if (s !== '' && /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(s)) val = Number(s)
        else val = row.text
      }
      payload[key] = val
    }
    const origName = orig?.name ?? ''
    const origPayload = orig?.payload ?? {}
    const mirrorRow = mirrorRid !== null ? editRows.find((r) => r.rid === mirrorRid) : undefined
    const mirrored = mirrorRow !== undefined && mirrorRow.key.trim() === 'name' && mirrorRow.kind === 'scalar'
    const nameRow = editRows.find((r) => r.key.trim() === 'name')
    const origMirrorEligible = orig !== null
      && Object.prototype.hasOwnProperty.call(origPayload, 'name')
      && origPayload['name'] === origName
    // 镜像行（原 payload.name === 旧 name 且未被显式改写）：payload.name 永远跟随最终顶层 name
    // （含高级 JSON 往返后、以及改回原名/C 任意最终值）；显式改写该行则保留显式值（下方 dirty 强制显式发送）
    if (mirrored && Object.prototype.hasOwnProperty.call(payload, 'name')) {
      payload['name'] = editName
    }
    // payload 是否被非镜像改动：镜像行文本随顶层 name 的变迁不算改动（由服务端同步或上方覆写承载）
    const dirtyRows = mirrored && mirrorRow !== undefined
      ? editRows.map((r) => (r.rid === mirrorRow.rid && r.orig
          ? { ...r, key: r.origKey, kind: r.origKind, text: r.origText }
          : r))
      : editRows
    const payloadDirty = orig === null
      ? true
      : (payloadRowsSig(dirtyRows) !== orig.rowsSig
        // 原为镜像但 name 行已被显式改写（含改回原值）→ 必须显式发送 payload 以保留显式值
        || (origMirrorEligible && nameRow !== undefined && !mirrored))
    const patch: EditPatch = { name: editName, confidence: conf }
    const origRationale = orig?.rationale ?? ''
    if (editRationale !== origRationale) patch.rationale = editRationale
    // payload 未改则不发送 payload（避免无条件带 payload.name 屏蔽服务端 name 同步分支）
    if (payloadDirty) patch.payload = payload
    return { ok: true, patch, full: { name: editName, payload, rationale: editRationale, confidence: conf } }
  }

  const saveDraft = async () => {
    setError('')
    let patch: EditPatch
    if (editAdvOpen) {
      // 高级 JSON 全文通道（原逻辑保留：JSON.parse → 对象校验 → updateCandidate）
      let parsed: EditPatch
      try {
        parsed = JSON.parse(editText)
      } catch (e) {
        setError(`${t('errInvalidJson')}: ${errText(e)}`)
        return
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setError(t('errPatchShape'))
        return
      }
      patch = parsed
    } else {
      const built = buildStructuredEdit()
      if (!built.ok) {
        setError(built.message)
        return
      }
      patch = built.patch
    }
    await act('saveDraft', async () => {
      unwrap(await api!.updateCandidate({ id: editId, patch }))
      setEditId('')
      setEditAdvOpen(false)
      setInfo(`✓ ${t('saveDraft')}`)
    })
  }

  // 结构化 ↔ 高级 JSON 切换：互相回填当前编辑态（解析/结构错误显式上墙，不静默丢弃）
  const openAdvancedEdit = (): void => {
    const built = buildStructuredEdit()
    if (!built.ok) {
      setError(built.message)
      return
    }
    setEditText(JSON.stringify(built.full, null, 2))
    setError('')
    setEditAdvOpen(true)
  }
  const closeAdvancedEdit = (): void => {
    let parsed: unknown
    try {
      parsed = JSON.parse(editText)
    } catch (e) {
      setError(`${t('errInvalidJson')}: ${errText(e)}`)
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setError(t('errPatchShape'))
      return
    }
    const obj = parsed as Record<string, unknown>
    const pl = obj['payload']
    if (!pl || typeof pl !== 'object' || Array.isArray(pl)) {
      setError(t('errPatchShape'))
      return
    }
    const plRec = pl as Record<string, unknown>
    // 往返后镜像判定：原 payload.name === 旧 name，且高级 JSON 里 payload.name 仍等于顶层 name（镜像值）
    // → 仍视为未显式编辑的镜像行（后续顶层改名继续同步）；改为其它值 → 显式保留
    const origPayload = editOrig?.payload
    const origName = editOrig?.name ?? ''
    const mirrorEligible = origPayload !== undefined
      && Object.prototype.hasOwnProperty.call(origPayload, 'name')
      && origPayload['name'] === origName
    const topName = typeof obj['name'] === 'string' ? obj['name'] : null
    const mirrorAfter = mirrorEligible && topName !== null
      && Object.prototype.hasOwnProperty.call(plRec, 'name')
      && typeof plRec['name'] === 'string' && plRec['name'] === topName
    let nextMirror: number | null = null
    const rows: PayloadEditRow[] = Object.entries(plRec).map(([key, value]) => {
      const vt = valueText(value)
      const rid = ++rowRid.current
      if (mirrorAfter && key === 'name' && nextMirror === null) nextMirror = rid
      const hasOrig = origPayload !== undefined && Object.prototype.hasOwnProperty.call(origPayload, key)
      const ov = hasOrig ? origPayload![key] : undefined
      const ots = hasOrig ? valueText(ov) : null
      return {
        rid,
        key,
        kind: vt.kind,
        text: vt.text,
        hasBase: true,
        baseKind: vt.kind,
        baseText: vt.text,
        baseValue: value,
        orig: hasOrig,
        origKey: hasOrig ? key : '',
        origKind: ots !== null ? ots.kind : vt.kind,
        origText: ots !== null ? ots.text : '',
        origValue: ov,
      }
    })
    setEditName(typeof obj['name'] === 'string' ? obj['name'] : '')
    setEditRationale(typeof obj['rationale'] === 'string' ? obj['rationale'] : '')
    setEditConfidence(obj['confidence'] === undefined ? '' : String(obj['confidence']))
    setEditRows(rows)
    setMirrorRid(nextMirror)
    setError('')
    setEditAdvOpen(false)
  }

  // 行编辑/删除：手工改动镜像 name 行 → 视为显式编辑（清除镜像标记，后续不再自动跟随顶层 name）
  const editRow = (rid: number, patch: { key?: string; text?: string }): void => {
    setEditRows((rows) => rows.map((r) => (r.rid === rid ? { ...r, ...patch } : r)))
    if (mirrorRid === rid) setMirrorRid(null)
  }
  const removeRow = (rid: number): void => {
    setEditRows((rows) => rows.filter((r) => r.rid !== rid))
    if (mirrorRid === rid) setMirrorRid(null)
  }

  const draftEditForm = (): ReactNode =>
    h(
      'div',
      { className: 'ow-form' },
      editAdvOpen
        ? h(Field, { label: t('payloadJson') },
            h(Textarea, {
              style: { minHeight: 140 },
              'aria-label': t('payloadJson'),
              value: editText,
              onChange: (e: { target: { value: string } }) => setEditText(e.target.value),
            }))
        : h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            h(Field, { label: t('name') },
              h(Input, { 'aria-label': t('name'), value: editName, onChange: (e: { target: { value: string } }) => setEditName(e.target.value) })),
            h(Field, { label: t('rationale') },
              h(Textarea, {
                style: { minHeight: 60 },
                'aria-label': t('rationale'),
                value: editRationale,
                onChange: (e: { target: { value: string } }) => setEditRationale(e.target.value),
              })),
            h(Field, { label: t('confidence') },
              h(Input, {
                type: 'number', min: 0, max: 1, step: '0.01',
                'aria-label': t('confidence'),
                style: { maxWidth: 120 },
                value: editConfidence,
                onChange: (e: { target: { value: string } }) => setEditConfidence(e.target.value),
              })),
            h('div', { className: 'ow-label' }, t('kbPayloadRows')),
            ...editRows.map((row) =>
              h(
                'div',
                { key: row.rid, className: 'ow-row' },
                h(Input, {
                  placeholder: t('kbPayloadKey'),
                  'aria-label': t('kbPayloadKey'),
                  style: { flex: 'none', maxWidth: 160 },
                  value: row.key,
                  onChange: (e: { target: { value: string } }) =>
                    editRow(row.rid, { key: e.target.value }),
                }),
                row.kind === 'json'
                  ? h(Textarea, {
                      'aria-label': t('kbJsonValue'),
                      placeholder: t('kbJsonValue'),
                      style: { minHeight: 48, flex: 1 },
                      value: row.text,
                      onChange: (e: { target: { value: string } }) =>
                        editRow(row.rid, { text: e.target.value }),
                    })
                  : h(Input, {
                      'aria-label': t('kbScalarValue'),
                      placeholder: t('kbScalarValue'),
                      value: row.text,
                      onChange: (e: { target: { value: string } }) =>
                        editRow(row.rid, { text: e.target.value }),
                    }),
                h(Button, {
                  kind: 'ghost',
                  disabled: !!busy,
                  onClick: () => removeRow(row.rid),
                }, t('delete')),
              ),
            ),
            h(
              'div',
              { className: 'ow-row' },
              h(Button, {
                kind: 'ghost',
                disabled: !!busy,
                onClick: () => setEditRows((rows) => [...rows, {
                  rid: ++rowRid.current, key: '', kind: 'scalar', text: '',
                  hasBase: false, baseKind: 'scalar', baseText: '', baseValue: undefined,
                  orig: false, origKey: '', origKind: 'scalar', origText: '', origValue: undefined,
                }]),
              }, `+ ${t('kbAddScalarRow')}`),
              h(Button, {
                kind: 'ghost',
                disabled: !!busy,
                onClick: () => setEditRows((rows) => [...rows, {
                  rid: ++rowRid.current, key: '', kind: 'json', text: '{}',
                  hasBase: false, baseKind: 'json', baseText: '', baseValue: undefined,
                  orig: false, origKey: '', origKind: 'json', origText: '', origValue: undefined,
                }]),
              }, `+ ${t('kbAddJsonRow')}`),
            ),
          ),
      h(
        'div',
        { className: 'ow-row' },
        h(Button, {
          kind: 'ghost',
          'aria-expanded': editAdvOpen,
          onClick: () => (editAdvOpen ? closeAdvancedEdit() : openAdvancedEdit()),
        }, t('kbAdvancedJson')),
      ),
      h(
        'div',
        { className: 'ow-row' },
        h(Button, { kind: 'default', disabled: !!busy, onClick: () => void saveDraft() },
          busy === 'saveDraft' ? t('busy') : t('saveDraft')),
        h(Button, { kind: 'ghost', onClick: () => { setEditId(''); setEditAdvOpen(false) } }, t('cancel')),
      ),
    )

  /** 预览条目（单条/批量共用）：摘要 + JSON `<pre>` 折叠（默认收起，点击展开；内容仍 JSON.stringify）。 */
  const previewItems = (tag: string): ReactNode[] =>
    (preview ?? []).map((p) => {
      const pid = String(p['id'])
      const pk = `${tag}:${pid}`
      const open = !!openPre[pk]
      return h(
        'div',
        { key: pid },
        h('p', {
          className: 'ow-note',
          style: { color: p['ok'] ? C.okFg : C.errFg, margin: '4px 0 0' },
        }, p['ok'] ? String(p['summary']) : `✗ ${String(p['error'] ?? '')}`),
        p['element']
          ? h(
              'div',
              null,
              h(Button, {
                kind: 'ghost',
                'aria-expanded': open,
                onClick: () => setOpenPre((m) => ({ ...m, [pk]: !m[pk] })),
              }, h('span', { 'aria-hidden': true }, open ? '▾ ' : '▸ '), t('kbPreviewJson')),
              open
                ? h('pre', { className: 'ow-mono' }, JSON.stringify(p['element'], null, 2))
                : null,
            )
          : null,
      )
    })

  const doPreview = async (ids: string[], tag: string) => {
    if (!selected || ids.length === 0) return
    await act('preview', async () => {
      const r = unwrap<{ previews: Array<Record<string, unknown>> }>(
        await api!.previewMaterialize({ name: selected!.name, version: selected!.version, ids }),
      )
      setPreview(r.previews)
      setPreviewFor(tag)
    })
  }

  const doMerge = async () => {
    if (!mergeId || !mergeInto.trim()) return
    await act('merge', async () => {
      unwrap(await api!.reviewCandidate({ id: mergeId, action: 'merge', mergeIntoName: mergeInto.trim() }))
      setMergeId('')
      setMergeInto('')
      setInfo(`✓ ${t('merge')} → ${mergeInto.trim()}`)
    })
  }

  const doApprove = async (id: string) => {
    await act('approve', async () => {
      unwrap(await api!.reviewCandidate({ id, action: 'approve' }))
      setInfo(`✓ ${t('approve')}`)
    })
  }

  const doReject = async (id: string) => {
    await act('reject', async () => {
      unwrap(await api!.reviewCandidate({ id, action: 'reject' }))
      setInfo(`✓ ${t('reject')}`)
    })
  }

  // W5：队列状态分组（以 DraftStatus 实际值 pending/approved/merged/rejected 计；默认全部）
  const statusN = (s: string): number => queue.filter((c) => String(c['status']) === s).length
  const queueTabs = [
    { key: 'all', label: t('filterAll'), badge: String(queue.length) },
    { key: 'pending', label: t('kbStatusPending'), badge: String(statusN('pending')) },
    { key: 'approved', label: t('kbStatusApproved'), badge: String(statusN('approved')) },
    { key: 'merged', label: t('kbStatusMerged'), badge: String(statusN('merged')) },
    { key: 'rejected', label: t('kbStatusRejected'), badge: String(statusN('rejected')) },
  ]
  const shownQueue = queueTab === 'all' ? queue : queue.filter((c) => String(c['status']) === queueTab)

  return h(
    'div',
    { className: 'ow-card' },
    h('h3', { className: 'ow-h2' }, t('tabKnowledge')),
    h('div', { className: 'ow-row' },
      h(Loading, { text: busy ? `${t('busy')} (${busy})` : '' }),
    ),
    h(ErrorBanner, { text: error }),
    h(OkBanner, { text: info }),
    !selected ? h('p', { className: 'ow-note' }, t('none')) : null,
    // W5 空态四步引导卡：已选包 + 已加载（两拉取都成功，切包/失败即失效）+ 原料与队列均空时显示
    selected && loaded && sources.length === 0 && queue.length === 0
      ? h(
          Card,
          { title: t('kbGuideTitle') },
          h(Steps, {
            steps: [
              { key: 'upload', label: t('kbGuideUpload') },
              { key: 'parse', label: t('kbGuideParse') },
              { key: 'review', label: t('kbGuideReview') },
              { key: 'materialize', label: t('kbGuideMaterialize') },
            ],
            current: 0,
          }),
          ...([
            ['upload', 'kbGuideUploadHint'],
            ['parse', 'kbGuideParseHint'],
            ['review', 'kbGuideReviewHint'],
            ['materialize', 'kbGuideMaterializeHint'],
          ] as const).map(([key, hintKey], idx) =>
            h('p', { key, className: 'ow-note' }, `${idx + 1}. ${t(hintKey)}`),
          ),
        )
      : null,
    h(
      Card,
      { title: t('upload') },
      h(
        Row,
        null,
        h('span', { className: 'ow-label' }, t('sourceType')),
        h(Select, {
          'aria-label': t('sourceType'),
          value: sourceType,
          onChange: (e: { target: { value: string } }) => setSourceType(e.target.value),
        }, ...['LEGACY_SYS', 'CASE_SAMPLE', 'POLICY', 'SCHEMA_API', 'WORK_ORDER', 'CONVERSATION', 'DOCUMENT'].map((k) => h('option', { key: k, value: k }, sourceTypeLabel(t, k)))),
        h('span', { className: 'ow-label' }, t('sourceName')),
        h(Input, { 'aria-label': t('sourceName'), placeholder: t('sourceNamePh'), value: sourceName, onChange: (e: { target: { value: string } }) => setSourceName(e.target.value) }),
      ),
      h(
        'div',
        { className: 'ow-field-col' },
        h('span', { className: 'ow-label' }, t('content')),
        h(Textarea, {
          'aria-label': t('content'),
          placeholder: t('contentPh'),
          value: content,
          onChange: (e: { target: { value: string } }) => setContent(e.target.value),
        }),
      ),
      h(Button,
        {
          kind: 'default',
          disabled: !!busy || !sourceName.trim() || !content.trim() || !selected,
          onClick: () =>
            void act('upload', async () => {
              unwrap(await api!.uploadSource({
                packageId: selected!.name,
                sourceType: sourceType as never,
                name: sourceName.trim(),
                content,
              }))
              setSourceName('')
              setContent('')
              setInfo(`✓ ${t('upload')}`)
            }),
        },
        busy === 'upload' ? t('busy') : t('upload'),
      ),
      h('div', { className: 'ow-row' },
        h('label', { className: 'ow-label', htmlFor: 'ow-batch-files' }, t('batchUpload')),
        h(Input, {
          id: 'ow-batch-files',
          type: 'file',
          multiple: true,
          
          style: { flex: 'none', minWidth: 260 },
          onChange: (e: { target: { files: FileList | null } }) =>
            setBatchFiles(e.target.files ? Array.from(e.target.files) : []),
        }),
        h(Button, {
          kind: 'ghost',
          disabled: !!busy || batchFiles.length === 0 || !selected,
          title: t('pickFiles'),
          onClick: () => void doBatchUpload(),
        }, `${t('batchUpload')} (${batchFiles.length})`),
      ),
      batchFiles.length > 0
        ? h('p', { className: 'ow-note' }, batchFiles.map((f) => f.name).join(' · '))
        : null,
    ),
    h(
      Card,
      { title: t('tabKnowledge') },
      h(Table, {
        columns: [
          { key: 'name', label: t('sourceName'), renderer: (_, i) => sources[i].name },
          { key: 'sourceType', label: t('sourceType'), renderer: (_, i) => sourceTypeLabel(t, sources[i].sourceType) },
          { key: 'status', label: t('status'), renderer: (_, i) => parseStatusLabel(t, sources[i].parseStatus) },
          { key: 'parseReport', label: t('parseReport'), className: 'ow-note', renderer: (_, i) => parseReports[sources[i].id] ?? '—' },
          {
            key: 'actions',
            label: t('actions'),
            // W5：解析合并单按钮 + 每行策略下拉（启发式 / DeepSeek API）；显式非默认 Select 样式类
            renderer: (_, i) => {
              const sid = sources[i].id
              const useApi = parseUseApi[sid] === true
              return h('span', { className: 'ow-actions' },
                h('span', { className: 'ow-label' }, t('parseStrategy')),
                h(Select, {
                  className: 'ow-ctx-sel',
                  'aria-label': t('parseStrategy'),
                  value: useApi ? 'api' : 'heuristic',
                  onChange: (e: { target: { value: string } }) =>
                    setParseUseApi((m) => ({ ...m, [sid]: e.target.value === 'api' })),
                },
                  h('option', { key: 'heuristic', value: 'heuristic' }, t('parseStrategyHeuristic')),
                  h('option', { key: 'api', value: 'api' }, t('parseStrategyApi')),
                ),
                h(Button, {
                  kind: 'ghost',
                  disabled: !!busy,
                  onClick: () =>
                    void act('parse', async () => {
                      const r = unwrap<{ engine: string; report: { received: number; accepted: number; idempotentSkipped: number; invalidDropped: number; engine: string } }>(
                        await api!.parseSource({ sourceId: sid, ...(useApi ? { useApi: true } : {}) }),
                      )
                      setParseReports((m) => ({ ...m, [sid]: formatReport(r.report) }))
                      setInfo(formatReport(r.report))
                    }),
                }, t('parse')),
              )
            },
          },
        ],
        rows: sources.map((s) => ({ id: s.id })),
        rowKey: (_, i) => sources[i].id,
        empty: t('kbQueueEmpty'),
      }),
    ),
    h(
      Card,
      { title: t('queue') },
      // 口径对账（R45 B01）：队列按当前包过滤——与审核计量的全工作区口径不同，显式标注防误对账
      h(
        'p',
        { className: 'ow-note', 'data-e2e': 'kb-queue-scope' },
        `${t('kbQueueScope')}: ${selected ? `${selected.name}@${selected.version}` : t('kbQueueScopeAll')}${t('kbQueueScopeHint')}`,
      ),
      // W5：队列按状态分组（计数 badge；默认全部；切换只过滤显示行，picked/行内展开按 id 匹配不受影响）
      h(Tabs, { items: queueTabs, value: queueTab, onChange: (k) => setQueueTab(k) }),
      h(Table, {
        columns: [
          { key: 'layer', label: t('layer') },
          { key: 'kind', label: t('kind') },
          { key: 'name', label: t('name') },
          { key: 'confidence', label: t('confidence') },
          { key: 'status', label: t('status') },
          { key: 'actions', label: t('actions') },
        ],
        children: shownQueue.length === 0
          ? h('tr', null, h('td', { colSpan: 6 }, t('kbQueueEmpty')))
          : shownQueue.map((c) => {
                const id = String(c['id'])
                const status = String(c['status'])
                const row: ReactNode[] = [
                  h('td', { key: 'l' }, String(c['layer'])),
                  h('td', { key: 'k' }, String(c['targetKind'])),
                  h('td', { key: 'n' }, String(c['name']),
                    c['conclusionLike'] ? h(Tag, { text: t('conclusion'), tone: 'warn' }) : null,
                    c['forcedReview'] ? h(Tag, { text: t('forcedReview'), tone: 'warn' }) : null),
                  h('td', { key: 'c' }, fmt(c['confidence'] as number, 2)),
                  h('td', { key: 's' }, status),
                ]
                const actions: ReactNode[] = []
                if (status === 'pending') {
                  actions.push(h(Button, {
                    key: 'edit',
                    kind: 'ghost',
                    disabled: !!busy,
                    onClick: () => startEditDraft(c),
                  }, t('editDraft')))
                  actions.push(h(Button, {
                    key: 'ap',
                    kind: 'ghost',
                    disabled: !!busy,
                    onClick: () => void doApprove(id),
                  }, t('approve')))
                  actions.push(h(Button, {
                    key: 'rj',
                    kind: 'ghost',
                    disabled: !!busy,
                    onClick: () => void doReject(id),
                  }, t('reject')))
                  actions.push(h(Button, {
                    key: 'mg',
                    kind: 'ghost',
                    disabled: !!busy,
                    onClick: () => { setMergeId(mergeId === id ? '' : id); setMergeInto('') },
                  }, t('merge')))
                }
                actions.push(h(Button, {
                  key: 'pv',
                  kind: 'ghost',
                  disabled: !!busy || !selected,
                  onClick: () => void doPreview([id], id),
                }, t('preview')))
                if (status === 'approved') {
                  actions.push(h(Button, {
                    key: 'pk',
                    kind: 'ghost',
                    disabled: !!busy,
                    'aria-label': `${t('select')} ${id}`,
                    'aria-pressed': picked.includes(id),
                    onClick: () => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id])),
                  }, picked.includes(id) ? '✓' : '+'))
                }
                row.push(h('td', { key: 'a' }, h('span', { className: 'ow-actions' }, ...actions)))

                const extras: ReactNode[] = []
                if (editId === id) {
                  extras.push(h('tr', { key: 'edit-row' },
                    h('td', { colSpan: 6 }, draftEditForm()),
                  ))
                }
                if (mergeId === id) {
                  extras.push(h('tr', { key: 'merge-row' },
                    h('td', { colSpan: 6 },
                      h('div', { className: 'ow-form' },
                        h(Field, { label: t('mergeInto') },
                          h(Input, {
                            'aria-label': t('mergeInto'),
                            list: 'ow-elem-names',
                            placeholder: t('elementName'),
                            value: mergeInto,
                            onChange: (e: { target: { value: string } }) => setMergeInto(e.target.value),
                          }),
                          h('datalist', { id: 'ow-elem-names' },
                            ...elementNames.map((n) => h('option', { key: n, value: n }))),
                        ),
                        h('div', { className: 'ow-row' },
                          h(Button, {
                            kind: 'default',
                            disabled: !!busy || !mergeInto.trim(),
                            onClick: () => void doMerge(),
                          }, t('merge')),
                          h(Button, { kind: 'ghost', onClick: () => setMergeId('') }, t('cancel')),
                        ),
                      )),
                  ))
                }
                if (previewFor === id && preview) {
                  extras.push(h('tr', { key: 'preview-row' },
                    h('td', { colSpan: 6 },
                      h('div', { className: 'ow-diff' },
                        h('strong', null, t('previewTitle')),
                        ...previewItems(id),
                        h(Button, {
                          kind: 'ghost',
                          onClick: () => { setPreview(null); setPreviewFor('') },
                        }, t('cancel')),
                      )),
                  ))
                }
                return h(Fragment, { key: id },
                  h('tr', null, ...row),
                  ...extras,
                )
              }),
      }),
      h(
        'div',
        { className: 'ow-row ow-kb-actions', 'data-e2e': 'kb-actions' },
        h(Button,
          {
            kind: 'ghost',
            disabled: !!busy || picked.length === 0 || !selected,
            onClick: () => void doPreview(picked, 'bulk'),
          },
          `1 · ${t('preview')} (${picked.length})`,
        ),
        // 零概念上手环（P2）：选中草案 → 试算（可逆试错——不写包，满意再采纳）
        h(Button,
          {
            kind: 'ghost',
            disabled: !!busy || picked.length === 0 || !selected || !props.onTrial,
            onClick: () => props.onTrial?.(picked),
          },
          `2 · ${t('trial')} (${picked.length})`,
        ),
        h(Button,
          {
            kind: 'default',
            disabled: !!busy || picked.length === 0 || !selected,
            onClick: () =>
              void act('materialize', async () => {
                const r = unwrap<{ applied: string[]; skipped: Array<{ id: string; reason: string }> }>(
                  await api!.materialize({ name: selected!.name, version: selected!.version, ids: picked }),
                )
                setPicked([])
                if (r.skipped.length > 0) setError(r.skipped.map((s) => `${s.id}: ${s.reason}`).join('; '))
                else setInfo(`✓ ${t('materialize')}: ${r.applied.length}`)
              }),
          },
          busy === 'materialize' ? t('busy') : `3 · ${t('materialize')} (${picked.length})`,
        ),
        h('span', { className: 'ow-note' }, t('kbActionsHint')),
      ),
      previewFor === 'bulk' && preview
        ? h('div', { className: 'ow-diff' },
            h('strong', null, t('previewTitle')),
            ...previewItems('bulk'),
            h(Button, {
              kind: 'ghost',
              onClick: () => { setPreview(null); setPreviewFor('') },
            }, t('cancel')),
          )
        : null,
    ),
  )
}
