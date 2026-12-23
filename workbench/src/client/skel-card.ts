import { h } from './react'
import type { ReactNode } from './types'
import { Tag, Field, Button, Input } from './ui'
import type { OgGraph } from './graph'

/**
 * 行清单编辑器（W2 收尾）：行态宽松派生自文本（逐行无损含空行——行编辑回写文本通道，
 * 保存解析零变），多行粘贴拦截后按选区合并再按行展开（行内余量不丢；
 * 单行 input 值消解换行会毁清单）。
 */
function lineListEditor(
  value: string,
  set: (v: string) => void,
  t: (k: string) => string,
  busy: string,
  label: string,
): ReactNode {
  const rows = value.split(/\r?\n/)
  const write = (next: string[]): void => set(next.join('\n'))
  return h(
    'div',
    { className: 'ow-row', style: { flexDirection: 'column', alignItems: 'stretch', gap: 6 } },
    ...rows.map((row, i) =>
      h('div', { key: i, className: 'ow-row', style: { gap: 6, alignItems: 'center' } },
        h(Input, {
          'aria-label': `${label} #${i + 1}`,
          value: row,
          style: { flex: '1 1 120px', minWidth: 90 },
          onChange: (e: { target: { value: string } }) => write(rows.map((r, j) => (j === i ? e.target.value : r))),
          onPaste: (e: {
            clipboardData?: { getData: (ty: string) => string }
            preventDefault: () => void
            target: { selectionStart: number | null; selectionEnd: number | null } | null
          }) => {
            const raw = e.clipboardData?.getData('text') ?? ''
            if (!/[\r\n]/.test(raw)) return
            e.preventDefault()
            // 选区合并后再展开（R1）：行内/行尾未选中余量不丢；尾部单个 '' 剥除（R2）——
            // 整行复制常态带尾换行，不剥会多出空行；仅剥一个，有意空行保留。
            const sel = e.target
            const start = typeof sel?.selectionStart === 'number' ? sel.selectionStart : row.length
            const end = typeof sel?.selectionEnd === 'number' ? sel.selectionEnd : row.length
            const lines = (row.slice(0, start) + raw + row.slice(end)).split(/\r?\n/)
            if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
            write([...rows.slice(0, i), ...lines, ...rows.slice(i + 1)])
          },
        }),
        h(Button, { kind: 'ghost', disabled: !!busy, onClick: () => write(rows.filter((_, j) => j !== i)) }, t('delete')),
      ),
    ),
    h('div', { className: 'ow-row' },
      h(Button, { kind: 'ghost', disabled: !!busy, onClick: () => write([...rows, '']) }, `+ ${t('skelRowAdd')}`)),
  )
}

/**
 * P1 批一 · 拆分步骤 5b（笔记 §2.5）：骨架门卡片（状态 Tag + 编辑表单）JSX 迁出。
 * skel* state 仍留主壳（与共享 busy/error/info 及 saveSkeleton 耦合），经 bag 传入；
 * 表单字段、必填/确认语义与保存/取消按钮原样。
 */
export function SkelCard(props: {
  t: (k: string) => string
  skeleton: OgGraph['skeleton']
  readOnly: boolean
  busy: string
  domain: string
  open: boolean
  setOpen: (v: boolean) => void
  skel: {
    code: string
    setCode: (v: string) => void
    ids: string
    setIds: (v: string) => void
    confirmed: boolean
    setConfirmed: (v: boolean) => void
    goal: string
    setGoal: (v: string) => void
    boundary: string
    setBoundary: (v: string) => void
    expected: string
    setExpected: (v: string) => void
    counter: string
    setCounter: (v: string) => void
  }
  onSave: () => void
}) {
  const { t, skeleton, readOnly, busy, domain, open, setOpen, skel } = props
  return h(
    'div',
    { key: 'skel', className: 'ogc-skel', style: { margin: 0, padding: 0 } },
    h(Tag, {
      text: t('skeleton'),
      tone: skeleton ? (skeleton.confirmed ? 'ok' : 'warn') : undefined,
    }),
    h(
      'span',
      { className: 'ow-note' },
      skeleton
        ? `${skeleton.confirmed ? t('skelConfirmed') : t('skelUnconfirmed')} · ${skeleton.ids.length} ID`
        : t('skelNone'),
    ),
    readOnly || open
      ? null
      : h(Button, {
          kind: 'ghost',
          disabled: !!busy,
          onClick: () => setOpen(true),
        }, t('skelEdit')),
    open
      ? h(
          'div',
          { className: 'ow-form', style: { width: '100%', marginTop: 6 } },
          h(Field, { label: t('skelCode') },
            h(Input, {
              'aria-label': t('skelCode'),
              value: skel.code,
              placeholder: domain,
              onChange: (e: { target: { value: string } }) => skel.setCode(e.target.value),
            })),
          h(Field, { label: t('skelIds') },
            lineListEditor(skel.ids, skel.setIds, t, busy, t('skelIds'))),
          h(Field, { label: t('skelGoal') },
            h(Input, {
              'aria-label': t('skelGoal'),
              value: skel.goal,
              onChange: (e: { target: { value: string } }) => skel.setGoal(e.target.value),
            })),
          h(Field, { label: t('skelBoundary') },
            h(Input, {
              'aria-label': t('skelBoundary'),
              value: skel.boundary,
              onChange: (e: { target: { value: string } }) => skel.setBoundary(e.target.value),
            })),
          h(Field, { label: t('skelExpected') },
            lineListEditor(skel.expected, skel.setExpected, t, busy, t('skelExpected'))),
          h(Field, { label: t('skelCounter') },
            lineListEditor(skel.counter, skel.setCounter, t, busy, t('skelCounter'))),
          h(
            'div',
            { className: 'ow-row' },
            h('label', { className: 'ow-note', style: { display: 'flex', gap: 6, alignItems: 'center' } },
              h('input', {
                type: 'checkbox',
                checked: skel.confirmed,
                onChange: (e: { target: { checked: boolean } }) => skel.setConfirmed(e.target.checked),
              }),
              t('skelConfirmed')),
            h(Button, { kind: 'default', disabled: !!busy, onClick: () => props.onSave() }, t('skelSave')),
            h(Button, { kind: 'ghost', onClick: () => setOpen(false) }, t('cancel')),
          ),
        )
      : null,
  )
}
