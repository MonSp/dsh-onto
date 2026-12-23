import { h, useState, useEffect, useCallback, useMemo, useRef, setReact } from './react'
import type { ReactNode } from './types'
import type { Ctx, PluginModule } from './types'
import { zh, en } from './locale'
import { CSS } from './styles'
import { installT } from './i18n'
import { useSharedSelected } from './shared'
import { unwrap, errText, selectedStore, pkgStatusLabel } from './helpers'
import type { SelectedPkg } from './helpers'
import { Tag, Row, Card, ErrorBanner, OkBanner, Loading, Field, PipelineView, Button, Select, Badge, Tabs } from './ui'
import { PackagesPanel, type VersionRow } from './panels/packages'
import { OverviewPanel, type OverviewJump } from './panels/overview'
import { ReleasePanel } from './panels/release'
import { ModelPanel } from './panels/model'
import { KnowledgePanel } from './panels/knowledge'
import { KOntologyPanel } from './panels/k-ontology'
import { ValidatePanel } from './panels/validate'
import { MetricsPanel } from './panels/metrics'
import { RunPanel } from './panels/run'
import { AuditPanel } from './panels/audit'
import { SourcePanel } from './panels/source'
import { ExperiencePanel } from './panels/experience'
import { GraphWorkbench } from './workbench'

const NS = 'dsh-onto.workbench'
const PANEL_ID = 'dsh-onto-workbench'
/** 右栏「本体图谱」页型：kind 为打开名，id 为实现身份（pane.tab 的 key）。 */
const GRAPH_TAB_ID = '@dsh-onto/workbench'
const GRAPH_TAB_KIND = 'ontology-graph'

/* ═══════════════════════════════════════════════════════════════════
 * P2 C1 任务流 IA：5 段（默认）↔ 原 9 tab（专家视图）
 * 单一 tab state 承载 9 旧键 + 'overview'；segmentOf(tab) 推导当前段。
 * ═══════════════════════════════════════════════════════════════════ */
type TabKey = 'overview' | 'model' | 'packages' | 'knowledge' | 'kOntology' | 'validate' | 'metrics' | 'run' | 'audit' | 'source' | 'experience'
type SegmentKey = 'overview' | 'model' | 'verify' | 'run' | 'knowledge'

const SEGMENTS: Array<{ key: SegmentKey; labelKey: string; ico: string; e2e: string; tabs: TabKey[] }> = [
  { key: 'overview', labelKey: 'segOverview', ico: '◉', e2e: 'seg-overview', tabs: ['overview', 'packages'] },
  { key: 'model', labelKey: 'segModel', ico: '▣', e2e: 'seg-model', tabs: ['model'] },
  { key: 'verify', labelKey: 'segVerify', ico: '✓', e2e: 'seg-verify', tabs: ['validate', 'metrics'] },
  { key: 'run', labelKey: 'segRun', ico: '▶', e2e: 'seg-run', tabs: ['run', 'audit'] },
  { key: 'knowledge', labelKey: 'segKnowledge', ico: '▤', e2e: 'seg-knowledge', tabs: ['knowledge', 'kOntology', 'experience', 'source'] },
]

const TAB_LABEL_KEY: Record<TabKey, string> = {
  overview: 'tabOverview',
  packages: 'tabPackages',
  model: 'tabModel',
  knowledge: 'tabKnowledge',
  kOntology: 'tabKOntology',
  validate: 'tabValidate',
  metrics: 'tabMetrics',
  run: 'tabRun',
  audit: 'tabAudit',
  source: 'tabSource',
  experience: 'tabExperience',
}

function segmentOf(tab: TabKey): SegmentKey {
  for (const s of SEGMENTS) if (s.tabs.includes(tab)) return s.key
  return 'overview'
}

export function createPlugin(React: typeof import('react')): PluginModule {
  setReact(React)
  return {
    inject: [
      'slots',
      'locale',
      'remote',
      'remote.ontoWorkspace',
      'remote.ontoModel',
      'remote.ontoValidate',
      'remote.ontoDerive',
      'remote.ontoKnowledge',
      'remote.ontoRuntime',
      'remote.ontoSource',
      'sidebarRightTabs',
    ],
    apply(ctx: Ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-onto-workbench: dictionaries')
      const t = ctx.locale.bind(NS)
      installT(t)

      ctx.effect(() => {
        const style = document.createElement('style')
        style.textContent = CSS
        document.head.appendChild(style)
        return () => {
          style.remove()
        }
      }, 'dsh-onto-workbench: styles')

      function PanelIcon({ size }: { size?: number }) {
        const px = size || 20
        return h(
          'svg',
          { viewBox: '0 0 24 24', width: px, height: px, 'aria-hidden': true, style: { display: 'block' } },
          h('rect', { x: 4, y: 4, width: 16, height: 16, rx: 3, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8 }),
          h('path', { d: 'M8 9h8M8 12h8M8 15h5', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
        )
      }

      function Workbench() {
        return h(AppRoot, { t, ctx })
      }

      /* ═══════════════════════════════════════════════════════════════
       * 包上下文条（P2 C1：常驻主区顶部，画布模式也在；只读）
       * 当前包 name@version / 状态 / 认证 / 域 / 包切换控件 / 自动首开标注。
       * 切换控件显式 className='ow-ctx-sel'（替换默认样式类，避免撞 J7 的 select 选择器下标）。
       * ═══════════════════════════════════════════════════════════════ */

      function PkgContextBar(props: {
        t: (k: string) => string
        apis: Ctx
        selected: SelectedPkg | null
        setSelected: (s: SelectedPkg | null) => void
        versions: VersionRow[]
        /** 当前面（仅在依赖中驱动认证徽章重取：离开画布盖章等写盘面后刷新 certificationSummary） */
        tab: TabKey
      }) {
        const { t, apis, selected, setSelected, versions, tab } = props
        const [cert, setCert] = useState<{ status: string; certified: number; total: number } | null>(null)
        useEffect(() => {
          if (!selected) {
            setCert(null)
            return
          }
          // 切包/切面先清旧值（不残留上一包/上一面的认证徽章），随后重取；alive 防护保留
          setCert(null)
          const mApi = apis.remote['ontoModel']
          if (!mApi) return
          let alive = true
          void (async () => {
            try {
              const c = unwrap<{ status: string; certified: number; total: number }>(
                await mApi.certificationSummary({ name: selected.name, version: selected.version }),
              )
              if (alive) setCert({ status: c.status, certified: c.certified, total: c.total })
            } catch {
              if (alive) setCert(null)
            }
          })()
          return () => {
            alive = false
          }
        }, [apis, selected, tab])
        const cur = selected
          ? versions.find((v) => v.name === selected.name && v.version === selected.version) ?? null
          : null
        const selValue = selected ? `${selected.name}@${selected.version}` : ''
        const certLabel = cert === null ? '' : cert.status === 'certified' ? t('certCertified') : cert.status === 'partial' ? t('certPartial') : t('certPending')
        return h(
          'div',
          { className: 'ow-ctx-bar', 'data-e2e': 'pkg-context' },
          h('span', { className: 'ow-label' }, t('selected')),
          selected && selected.auto === true ? h(Tag, { text: t('autoOpened') }) : null,
          cur
            ? h(Tag, { text: pkgStatusLabel(t, cur.status), tone: cur.status === 'ISSUED' ? 'ok' : cur.status === 'IN_REVIEW' ? 'warn' : undefined })
            : null,
          cert && (cert.certified > 0 || cert.status !== 'pending')
            ? h(Badge, {
                text: `${t('certTitle')}: ${t('certCountLabel')} ${cert.certified}/${cert.total}`,
                title: certLabel === '' ? t('certHint') : `${certLabel} · ${t('certHint')}`,
                tone: cert.status === 'certified' ? 'ok' : cert.status === 'partial' ? 'warn' : undefined,
              })
            : null,
          cur ? h('span', { className: 'ow-note' }, `${t('domain')}: ${cur.domain}`) : null,
          h(
            Select,
            {
              className: 'ow-ctx-sel',
              'data-e2e': 'pkg-ctx-select',
              'aria-label': t('selected'),
              value: selValue,
              onChange: (e: { target: { value: string } }) => {
                const v = e.target.value
                if (v === '') {
                  setSelected(null)
                  return
                }
                const at = v.lastIndexOf('@')
                if (at > 0) setSelected({ name: v.slice(0, at), version: v.slice(at + 1) })
              },
            },
            h('option', { key: '', value: '' }, t('none')),
            ...versions.map((v) =>
              h('option', { key: `${v.name}@${v.version}`, value: `${v.name}@${v.version}` }, `${v.name}@${v.version} · ${pkgStatusLabel(t, v.status)}`),
            ),
          ),
        )
      }

      /* ═══════════════════════════════════════════════════════════════
       * 根组件：tab（5 段任务流 / 专家视图）+ 选中包状态
       * ═══════════════════════════════════════════════════════════════ */

      function AppRoot(props: { t: (k: string) => string; ctx: Ctx }) {
        const { t, ctx: apis } = props
        // 单一 tab state：默认落「概览」（P2 C1）；expert=true 切回原 9 tab 导航
        const [tab, setTab] = useState<TabKey>('overview')
        const [expert, setExpert] = useState(false)
        const [versions, setVersions] = useState<VersionRow[]>([])
        // 与右栏图谱 tab 共享的包选中态（P1 修正）
        const [selected, setSelectedRaw] = useSharedSelected()
        const [listError, setListError] = useState('')
        // 零概念上手环（P2）：知识面板选中草案 → 试算（切运行面板带 trialDraftIds）
        const [trialDraftIds, setTrialDraftIds] = useState<string[] | null>(null)

        // P2 C1：选包只写共享 selectedStore，不再自动跳建模（停留当前段/子页；显式跳转由概览/上下文条提供）
        const setSelected = (s: SelectedPkg | null): void => {
          setSelectedRaw(s)
        }

        const reload = useCallback(async () => {
          const api = apis.remote['ontoWorkspace']
          if (!api) {
            setListError('remote.ontoWorkspace missing')
            return
          }
          try {
            const raw = await api.listVersions()
            const out = unwrap<VersionRow[]>(raw)
            setVersions(Array.isArray(out) ? out : [])
            setListError(Array.isArray(out) ? '' : `unexpected listVersions payload: ${errText(raw).slice(0, 160)}`)
          } catch (e) {
            setVersions([])
            setListError(errText(e))
          }
        }, [apis])

        useEffect(() => {
          void reload()
        }, [reload])

        // 专家视图：原 9 项 nav 逐字不变（顺序/标签/图标/行为）
        const nav: Array<[TabKey, string, string]> = [
          ['model', t('tabModel'), '▣'],
          ['packages', t('tabPackages'), '☰'],
          ['knowledge', t('tabKnowledge'), '▤'],
          ['validate', t('tabValidate'), '✓'],
          ['metrics', t('tabMetrics'), '◫'],
          ['run', t('tabRun'), '▶'],
          ['audit', t('tabAudit'), '◈'],
          ['source', t('tabSource'), '⇄'],
          ['experience', t('tabExperience'), '◎'],
        ]

        const seg = segmentOf(tab)
        const pageTitle = t(TAB_LABEL_KEY[tab])
        const isCanvas = tab === 'model'
        const tabsForSeg = SEGMENTS.find((s) => s.key === seg)?.tabs ?? ['overview']
        const showTabs = !expert && tabsForSeg.length > 1

        return h(
          'div',
          { className: 'ow-shell' },
          h(
            'nav',
            { className: 'ow-nav', 'aria-label': t('title') },
            h(
              'div',
              { className: 'brand' },
              h(
                'span',
                { className: 'brand-mark', 'aria-hidden': true },
                h(
                  'svg',
                  { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none' },
                  h('circle', { cx: 6, cy: 12, r: 2.2, fill: 'currentColor' }),
                  h('circle', { cx: 18, cy: 6, r: 2.2, fill: 'currentColor' }),
                  h('circle', { cx: 18, cy: 18, r: 2.2, fill: 'currentColor' }),
                  h('path', { d: 'M8 11l8-4M8 13l8 4', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' }),
                ),
              ),
              h(
                'span',
                { className: 'brand-text' },
                h('b', null, 'dsh-onto'),
                h('span', { className: 'brand-sub' }, t('brandSub')),
              ),
            ),
            ...(expert
              ? nav.map(([key, label, ico]) =>
                  h(
                    Button,
                    {
                      key,
                      type: 'button',
                      className: tab === key ? 'on' : '',
                      onClick: () => setTab(key),
                      title: label,
                    },
                    h('span', { className: 'ico' }, ico),
                    label,
                  ),
                )
              : SEGMENTS.map((s) =>
                  h(
                    Button,
                    {
                      key: s.key,
                      type: 'button',
                      className: seg === s.key ? 'on seg' : 'seg',
                      'data-e2e': s.e2e,
                      onClick: () => {
                        if (segmentOf(tab) !== s.key) setTab(s.tabs[0])
                      },
                      title: t(s.labelKey),
                    },
                    h('span', { className: 'ico' }, s.ico),
                    t(s.labelKey),
                  ),
                )),
            h(
              'div',
              { className: 'ow-nav-foot' },
              h(
                Button,
                {
                  type: 'button',
                  className: 'ow-expert',
                  'aria-pressed': expert,
                  'aria-label': t('expertView'),
                  'data-e2e': 'expert-toggle',
                  onClick: () => {
                    if (!expert) {
                      // 从概览（tab 不在 9 项内）打开专家视图 → 落包管理；其余保持当前 tab
                      if (tab === 'overview') setTab('packages')
                      setExpert(true)
                    } else {
                      // 退出专家视图保位：五段内子页保持；不在五段内的（包管理等）回落概览
                      const segDef = SEGMENTS.find((s) => s.tabs.includes(tab))
                      if (!segDef && tab !== 'overview') setTab('overview')
                      setExpert(false)
                    }
                  },
                  title: t('expertViewHint'),
                },
                h('span', { className: 'ico' }, '⚙'),
                t('expertView'),
              ),
            ),
          ),
          h(
            'div',
            { className: isCanvas ? 'ow-main canvas' : 'ow-main' },
            h(PkgContextBar, { t, apis, selected, setSelected, versions, tab }),
            listError ? h(ErrorBanner, { text: `包列表：${listError}` }) : null,
            isCanvas
              ? h(
                  'div',
                  { className: 'ow-main-body' },
                  h(ModelPanel, { key: 'model', t, apis, selected }),
                )
              : h(
                  'div',
                  { className: 'ow-main-body' },
                  h(
                    'div',
                    { className: 'ow-wrap', style: { paddingBottom: 8 } },
                    h(
                      'div',
                      { className: 'ow-head' },
                      h('h2', { className: 'ow-h1' }, pageTitle),
                      tab === 'overview' ? h('span', { className: 'ow-sub' }, `${t('title')} · ${t('subtitle')}`) : null,
                    ),
                  ),
                  h(
                    'div',
                    { className: 'ow-wrap' },
                    showTabs
                      ? h(Tabs, {
                          items: tabsForSeg.map((k) => ({ key: k, label: t(TAB_LABEL_KEY[k]) })),
                          value: tab,
                          onChange: (k) => setTab(k as TabKey),
                        })
                      : null,
                    tab === 'overview'
                      ? h(OverviewPanel, {
                          t,
                          apis,
                          versions,
                          selected,
                          setSelected,
                          onJump: (k: OverviewJump) => setTab(k),
                        })
                      : tab === 'packages'
                        ? h(
                            'div',
                            null,
                            h(PackagesPanel, { t, apis, versions, reload, selected, setSelected }),
                            h(ReleasePanel, { t, apis }),
                          )
                        : tab === 'knowledge'
                          ? h(KnowledgePanel, {
                              t,
                              apis,
                              selected,
                              onTrial: (ids: string[]) => {
                                setTrialDraftIds(ids)
                                setTab('run')
                              },
                            })
                          : tab === 'kOntology'
                            ? h(KOntologyPanel, { t, apis })
                            : tab === 'validate'
                              ? h(ValidatePanel, { t, apis, selected, onJump: (k) => setTab(k) })
                            : tab === 'metrics'
                              ? h(MetricsPanel, { t, apis })
                              : tab === 'audit'
                                ? h(AuditPanel, { t, apis })
                                : tab === 'source'
                                  ? h(SourcePanel, { t, apis, selected })
                                  : tab === 'experience'
                                    ? h(ExperiencePanel, { t, apis })
                                    : h(RunPanel, {
                                        t, apis, selected,
                                        trialDraftIds,
                                        onTrialDone: () => setTrialDraftIds(null),
                                      }),
                  ),
                ),
          ),
        )
      }

      /* ═══════════════════════════════════════════════════════════════
       * 右栏「本体图谱」tab：对话留 main，图谱常驻右栏（P1 修正）
       * ═══════════════════════════════════════════════════════════════ */

      function GraphRightTab() {
        const [selected, setSelected] = useSharedSelected()
        const [versions, setVersions] = useState<VersionRow[]>([])
        const [listError, setListError] = useState('')
        useEffect(() => {
          const api = ctx.remote['ontoWorkspace']
          if (!api) return
          void (async () => {
            try {
              const out = unwrap<VersionRow[]>(await api.listVersions())
              const rows = Array.isArray(out) ? out : []
              setVersions(rows)
              setListError('')
              // 未选包时自动选第一个（右栏首开即有图）——显式标注 auto（上下文条「自动首开」；手动选择清除）
              if (!selectedStore.get() && rows.length > 0) {
                selectedStore.set({ name: rows[0].name, version: rows[0].version, auto: true })
              }
            } catch (e) {
              setListError(errText(e))
            }
          })()
        }, [])
        const selValue = selected ? `${selected.name}@${selected.version}` : ''
        return h(
          'div',
          { className: 'ow-wrap ogc-right' },
          h(
            'div',
            { className: 'ow-row' },
            h('span', { className: 'ow-label' }, t('rightSelected')),
            h(Select,
              {
                'aria-label': t('rightSelected'),
                value: selValue,
                onChange: (e: { target: { value: string } }) => {
                  const v = e.target.value
                  const at = v.lastIndexOf('@')
                  if (at > 0) setSelected({ name: v.slice(0, at), version: v.slice(at + 1) })
                },
              },
              versions.length === 0
                ? h('option', { key: '', value: '' }, t('none'))
                : null,
              ...versions.map((v) =>
                h(
                  'option',
                  { key: `${v.name}@${v.version}`, value: `${v.name}@${v.version}` },
                  `${v.name}@${v.version} · ${pkgStatusLabel(t, v.status)}`,
                )),
            ),
          ),
          listError ? h(ErrorBanner, { text: listError }) : null,
          selected
            ? h(
                'div',
                { className: 'ogc-right-fill' },
                h(GraphWorkbench, { t, apis: ctx, selected }),
              )
            : h('p', { className: 'ow-note' }, t('none')),
        )
      }

      // 右栏 tab 类型（guide 卡片可发现）+ tab 内容席位
      ctx.effect(
        () =>
          ctx.sidebarRightTabs.register({
            id: GRAPH_TAB_ID,
            kind: GRAPH_TAB_KIND,
            title: () => t('graphTabTitle'),
            guide: [
              {
                id: 'main',
                order: 100,
                title: () => t('graphTabTitle'),
                description: () => t('graphTabDesc'),
              },
            ],
          }),
        'dsh-onto-workbench: ontology-graph tab',
      )
      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.right.pane.tab', () =>
            ctx.slots.register(
              { name: 'sidebar.right.pane.tab', key: GRAPH_TAB_ID, locale: NS },
              GraphRightTab,
            ),
          ),
        'dsh-onto-workbench: ontology-graph body',
      )

      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, Workbench),
      )
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 1, locale: NS, label: () => t('panel') },
          PanelIcon,
        ),
      )
    },
  }
}
