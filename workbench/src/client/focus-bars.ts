import { h } from './react'
import { ErrorBanner, OkBanner, Button, Stat } from './ui'
import type { ScStep } from './use-play'

/**
 * P1 批一 · 拆分步骤 5a（笔记 §2.5）：横幅区（toast + 场景聚焦条 + pipeline 播放条）
 * JSX 迁出——文案、按钮、播放控件与 noPipeline 空态原样。
 */
export function FocusBars(props: {
  t: (k: string) => string
  error: string
  info: string
  focusScenario: string | null
  activeSc: Record<string, unknown> | null
  focusSet: Set<string> | null
  pipeline: ScStep[]
  playIndex: number
  setPlayIndex: (v: number | ((prev: number) => number)) => void
  playing: boolean
  setPlaying: (v: boolean | ((prev: boolean) => boolean)) => void
  playSpeed: number
  setPlaySpeed: (v: number) => void
  onExitFocus: () => void
}) {
  const { t, error, info, focusScenario, activeSc, focusSet, pipeline, playIndex, playing, playSpeed } = props
  return h(
    'div',
    { className: 'ogc-stage-banners' },
    h(ErrorBanner, { text: error }),
    h(OkBanner, { text: info }),
    focusScenario
      ? h(
          'div',
          { className: 'ogc-focus-bar', style: { marginBottom: 8 } },
          h('span', null,
            `${t('focusScenario')}：`,
            h('b', null, activeSc ? String(activeSc['name'] ?? focusScenario) : focusScenario),
            ` · ${focusSet ? focusSet.size : 0} ${t('focusNodes')}`),
          h(Button, { kind: 'ghost', 'aria-label': t('exitFocus'), onClick: () => props.onExitFocus() }, '✕'),
        )
      : null,
    focusScenario && pipeline.length > 0
      ? h(
          'div',
          { className: 'ogc-playbar', style: { marginBottom: 8 } },
          h(Button, {
            kind: 'ghost',
            onClick: () => props.setPlayIndex((i) => Math.max(0, i - 1)),
            disabled: playIndex <= 0,
          }, t('prevStep')),
          h(Button, {
            kind: 'default',
            onClick: () => {
              if (playIndex >= pipeline.length - 1) props.setPlayIndex(0)
              props.setPlaying((p) => !p)
            },
          }, playing ? t('pause') : t('play')),
          h(Button, {
            kind: 'ghost',
            onClick: () => props.setPlayIndex((i) => Math.min(pipeline.length - 1, i + 1)),
            disabled: playIndex >= pipeline.length - 1,
          }, t('nextStep')),
          h('input', {
            type: 'range',
            min: 0,
            max: Math.max(0, pipeline.length - 1),
            value: Math.max(0, playIndex),
            'aria-label': t('playProgress'),
            onChange: (e: { target: { value: string } }) => {
              props.setPlaying(false)
              props.setPlayIndex(Number(e.target.value))
            },
            style: { flex: 1, minWidth: 120 },
          }),
          h(Stat, {},
            `${Math.max(0, playIndex) + (playIndex >= 0 ? 1 : 0)} / ${pipeline.length} ${t('stepOf')}`),
          h('label', { className: 'ow-note' }, t('speed')),
          h('select', {
            'aria-label': t('speed'),
            value: String(playSpeed),
            onChange: (e: { target: { value: string } }) => props.setPlaySpeed(Number(e.target.value)),
          },
            h('option', { value: '0.5' }, '0.5×'),
            h('option', { value: '1' }, '1×'),
            h('option', { value: '2' }, '2×'),
          ),
          playIndex >= 0 && pipeline[playIndex]
            ? h(Stat, {},
                h('b', null, pipeline[playIndex].stepId),
                ' ',
                pipeline[playIndex].stepType)
            : null,
        )
      : null,
    focusScenario && pipeline.length === 0
      ? h('p', { className: 'ow-note' }, t('noPipeline'))
      : null,
  )
}
