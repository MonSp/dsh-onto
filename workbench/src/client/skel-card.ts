import { h } from './react'
import { Tag, Field } from './ui'
import type { OgGraph } from './graph'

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
      : h('button', {
          className: 'ow-btn ghost',
          disabled: !!busy,
          onClick: () => setOpen(true),
        }, t('skelEdit')),
    open
      ? h(
          'div',
          { className: 'ow-form', style: { width: '100%', marginTop: 6 } },
          h(Field, { label: t('skelCode') },
            h('input', {
              className: 'ow-in',
              value: skel.code,
              placeholder: domain,
              onChange: (e: { target: { value: string } }) => skel.setCode(e.target.value),
            })),
          h(Field, { label: t('skelIds') },
            h('textarea', {
              className: 'ow-textarea',
              style: { minHeight: 90 },
              value: skel.ids,
              onChange: (e: { target: { value: string } }) => skel.setIds(e.target.value),
            })),
          h(Field, { label: t('skelGoal') },
            h('input', {
              className: 'ow-in',
              value: skel.goal,
              onChange: (e: { target: { value: string } }) => skel.setGoal(e.target.value),
            })),
          h(Field, { label: t('skelBoundary') },
            h('input', {
              className: 'ow-in',
              value: skel.boundary,
              onChange: (e: { target: { value: string } }) => skel.setBoundary(e.target.value),
            })),
          h(Field, { label: t('skelExpected') },
            h('textarea', {
              className: 'ow-textarea',
              style: { minHeight: 48 },
              value: skel.expected,
              onChange: (e: { target: { value: string } }) => skel.setExpected(e.target.value),
            })),
          h(Field, { label: t('skelCounter') },
            h('textarea', {
              className: 'ow-textarea',
              style: { minHeight: 48 },
              value: skel.counter,
              onChange: (e: { target: { value: string } }) => skel.setCounter(e.target.value),
            })),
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
            h('button', { className: 'ow-btn', disabled: !!busy, onClick: () => props.onSave() }, t('skelSave')),
            h('button', { className: 'ow-btn ghost', onClick: () => setOpen(false) }, t('cancel')),
          ),
        )
      : null,
  )
}
