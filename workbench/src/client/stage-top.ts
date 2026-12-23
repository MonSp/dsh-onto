import { h } from './react'
import { Tag, Button, Stat } from './ui'
import { C } from '../ui-kit/tokens'

/**
 * P1 批一 · 拆分步骤 6（笔记 §2.5）：画布顶栏（主模型 chip/草稿数/批量✓/刷新/清单视图/
 * 窄屏抽屉触发/搜索/布局与标签密度 select/ISSUED Tag）JSX 迁出。
 * 「清单视图」按钮文案与 button 角色原样（J7 依赖）；其余文案/可及名不变。
 */
export function StageTop(props: {
  t: (k: string) => string
  draftCount: number
  readOnly: boolean
  busy: string
  onBatchApprove: () => void
  onRefresh: () => void
  onListView?: () => void
  narrowOpen: boolean
  setNarrowOpen: (v: boolean | ((prev: boolean) => boolean)) => void
  searchQ: string
  setSearchQ: (v: string) => void
  onSearch: () => void
  onResetView: () => void
  focusScenario: string | null
  layoutPref: 'force' | 'column' | 'chain'
  setLayoutPref: (v: 'force' | 'column' | 'chain') => void
  bumpViewport: () => void
  labelMode: 'main' | 'all' | 'hover'
  setLabelMode: (v: 'main' | 'all' | 'hover') => void
}) {
  const { t, draftCount, readOnly, busy, narrowOpen, searchQ, focusScenario, layoutPref, labelMode } = props
  return h(
    'div',
    { className: 'ogc-stage-top' },
    h('span', {
      className: 'ogc-chip',
      title: t('primaryModelChip'),
      style: { maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
    }, t('primaryModelChip')),
    h(Stat, { title: t('draftCount') }, `${t('draftCount')} ${draftCount}`),
    !readOnly && draftCount > 0
      ? h(Button, {
          kind: 'default',
          disabled: !!busy,
          'aria-label': t('approveAll'),
          onClick: () => props.onBatchApprove(),
          title: t('approveAll'),
        }, busy === 'batch' ? '…' : '✓')
      : null,
    h(Button, {
      kind: 'ghost',
      disabled: !!busy,
      'aria-label': t('refresh'),
      onClick: () => props.onRefresh(),
      title: t('refresh'),
    }, '↻'),
    // 清单视图入口（主区画布 ↔ 元素表格/编辑表单/YAML 通道；右栏 tab 不传不渲染）
    props.onListView
      ? h(Button, {
          kind: 'ghost',
          onClick: () => props.onListView?.(),
          title: t('listView'),
        }, `☰ ${t('listView')}`)
      : null,
    // P1 ④：窄屏（<1100px）悬浮栈改可展开抽屉——触发钮仅窄屏显示（CSS 切换 display）
    h(Button, {
      kind: 'ghost', className: 'ogc-drawer-trigger',
      'aria-expanded': narrowOpen,
      onClick: () => props.setNarrowOpen((v) => !v),
      title: t('narrowPanels'),
    }, `◫ ${t('narrowPanels')}`),
    h(
      'div',
      { className: 'ogc-search' },
      h('input', {
        'aria-label': t('searchPh'),
        placeholder: t('searchPh'),
        value: searchQ,
        onChange: (e: { target: { value: string } }) => props.setSearchQ(e.target.value),
        onKeyDown: (e: { key: string }) => {
          if (e.key === 'Enter') props.onSearch()
        },
      }),
      h(Button, { kind: 'ghost', 'aria-label': t('search'), title: t('search'), onClick: () => props.onSearch() }, t('search')),
      h(Button, { kind: 'ghost', onClick: () => props.onResetView() }, t('resetView')),
    ),
    h(
      'div',
      {
        className: 'ogc-search',
        title: focusScenario ? t('scenarioFocusHint') : t('layoutMode'),
      },
      h('span', { className: 'ow-note' }, t('layoutMode')),
      h('select', {
        'aria-label': t('layoutMode'),
        value: focusScenario ? 'chain' : layoutPref,
        disabled: !!focusScenario,
        onChange: (e: { target: { value: string } }) => {
          const v = e.target.value
          if (v === 'force' || v === 'column' || v === 'chain') props.setLayoutPref(v)
          props.bumpViewport()
        },
        style: {
          padding: '5px 8px',
          borderRadius: 8,
          border: `1px solid ${C.lineStrong}`,
          fontSize: 12.5,
          background: C.bgSurface,
          color: 'inherit',
        },
      },
        h('option', { value: 'force' }, t('layoutForce')),
        h('option', { value: 'column' }, t('layoutColumn')),
        h('option', { value: 'chain', disabled: !focusScenario }, t('layoutChain')),
      ),
    ),
    h(
      'div',
      { className: 'ogc-search', title: t('labelDensity') },
      h('span', { className: 'ow-note' }, t('labelDensity')),
      h('select', {
        'aria-label': t('labelDensity'),
        value: labelMode,
        onChange: (e: { target: { value: string } }) => {
          const v = e.target.value
          if (v === 'main' || v === 'all' || v === 'hover') props.setLabelMode(v)
        },
        style: {
          padding: '5px 8px',
          borderRadius: 8,
          border: `1px solid ${C.lineStrong}`,
          fontSize: 12.5,
          background: C.bgSurface,
          color: 'inherit',
        },
      },
        h('option', { value: 'main' }, t('labelMain')),
        h('option', { value: 'all' }, t('labelAll')),
        h('option', { value: 'hover' }, t('labelHover')),
      ),
    ),
    readOnly ? h(Tag, { text: 'ISSUED', tone: 'ok' }) : null,
  )
}
