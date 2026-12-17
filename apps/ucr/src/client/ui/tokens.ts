/**
 * ui-kit · A1 token 基座（P1 批一；报告 §6 方案 D1「仓库级 ui-kit/ 纯 TS 源」）。
 * 位置偏差【已记录】：workbench tsconfig `rootDir: src` 拒绝仓库级目录（TS6059），
 * 落位 `workbench/src/ui-kit/`——仍在 workbench 包内、由 esbuild 内联，批二 scaffold
 * 复制源不受影响。
 *
 * 纪律：
 *  - ①归并阶段：回退值 = 现值 → 零视觉 diff（E2E 内容/结构契约不受影响）；
 *  - 宿主 DSW 已有的色 token（brand、line、label 系、fill）**不在本仓 :root 定义**，
 *    只做 `var(--dsw-alias-*, 现值)` 引用——宿主注入值优先、回退兜底，绝不覆盖宿主；
 *  - 新增语义色在 :root 定义（宿主无同名变量 → 渲染即回退现值，定义与回退同值双保险），
 *    ⑥ DeepSeek 视觉档切值时只改本文件 SPEC 单点；
 *  - SVG presentation attribute 不解析 var()，graph.ts 调色板走 PALETTE 常量；
 *  - 产物层纪律：本文件由 esbuild 内联进 client.js（classic script），不新增运行时依赖；
 *  - 镜像纪律：本文件经 scripts/sync-plugin-template.mjs 与 core/src/scaffold.ts 原样拷贝为
 *    apps/{ebc,ucr,wst}/src/client/ui/tokens.ts 及生成物 src/client/ui/tokens.ts——apps 侧
 *    当前零导入者（kit 组件暂未消费 tokens），属同源镜像须保留，勿当死代码删除。
 *
 * 字号阶/间距/圆角/阴影的取值切换（--dsw-font-size-* / --dsw-space-* / --dsw-radius-* /
 * shadow 三档）按任务口径归 ⑥ 视觉档，本文件①阶段不含。
 */

/** key → [hex, host?]；host=true 表示宿主 DSW 已定义同名变量（本仓只引用不定义）。 */
const SPEC = {
  /* ── brand：用户已拍板 DeepSeek 蓝 #4d6bfe（P1 替换批，覆盖 #3b6fd4）；
   *    host=false → 本仓 :root 显式定义，当前渲染恒为拍板值；宿主若日后定义
   *    同名变量则取决于样式表层叠顺序（宿主当前未定义——harness ui-theme 实测） ── */
  brand: ['#4d6bfe', false],
  /* ── 宿主已有（引用 + 现值回退；fill 回退按笔记 §1.2 统一为 #eef2ff） ── */
  line: ['#e5e7eb', true],
  labelPrimary: ['#1c2333', true],
  labelSecondary: ['#6b7280', true],
  fill: ['#eef2ff', true],
  /* ── 新增：线框三档（浅边/输入边/聚焦外圈） ── */
  lineSoft: ['#f0f1f4', false],
  lineStrong: ['#d1d5db', false],
  lineFocus: ['#c7d7f8', false],
  edgeLine: ['#a8b0c3', false],
  /* ── 新增：文字层级 ── */
  labelTertiary: ['#9aa3b2', false],
  labelStrong: ['#374151', false],
  /* ── 新增：背景四档（页面/表面/画布/次级）——⑥ DeepSeek 视觉档切值（笔记 §1.3） ── */
  bgPage: ['#f7f8fa', false],
  bgSurface: ['#ffffff', false],
  bgCanvas: ['#f6f7fb', false],
  bgSubtle: ['#f0f1f5', false],
  /* ── 新增：品牌衍生（step-bar 高亮/试算横幅描边）——P1 批三随 brand #4d6bfe 复调：
   *    brand 同色相族（≈230°）派生——strong=brand 压明度/降饱和（L 65%→53%），
   *    soft=brand 与白 ≈1:5 混色浅底（strong on soft 对比度 4.8:1） ── */
  brandStrong: ['#2f56e0', false],
  brandSoft: ['#dfe6ff', false],
  fillStrong: ['#c7d2fe', false],
  /* ── 新增：状态色三档制（ok/warn/err 的 bg/fg/border + 深字/描边强调） ── */
  okBg: ['#dcfce7', false],
  okFg: ['#166534', false],
  okBorder: ['#bbf7d0', false],
  warnBg: ['#fef3c7', false],
  warnFg: ['#92400e', false],
  warnFgStrong: ['#78350f', false],
  warnEdge: ['#d97706', false],
  errBg: ['#fee2e2', false],
  errFg: ['#b91c1c', false],
  errFgStrong: ['#7f1d1d', false],
  errBorder: ['#fecaca', false],
  errEdge: ['#dc2626', false],
  /* ── 新增：信息条 / 画布点阵 / 图例语义色 ── */
  infoFg: ['#1e3a8a', false],
  infoBg: ['#eef2ff', false],
  gridDot: ['#d5dae5', false],
  graphO3: ['#16a34a', false],
  graphQueue: ['#999', false],
  graphDerived: ['#7c3aed', false],
} as const satisfies Record<string, readonly [string, boolean]>

export type TokenKey = keyof typeof SPEC

const kebab = (k: string): string => k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)
const varName = (k: TokenKey): string => `--dsw-alias-${kebab(k)}`

function build(): { c: Record<TokenKey, string>; palette: Record<TokenKey, string>; defs: string[] } {
  const c = {} as Record<TokenKey, string>
  const palette = {} as Record<TokenKey, string>
  const defs: string[] = []
  for (const k of Object.keys(SPEC) as TokenKey[]) {
    const [hex, host] = SPEC[k]
    c[k] = `var(${varName(k)}, ${hex})`
    palette[k] = hex
    // 宿主已有 token 不在本仓 :root 定义（防覆盖宿主注入值）
    if (!host) defs.push(`${varName(k)}:${hex}`)
  }
  return { c, palette, defs }
}

const built = build()

/** 语义色引用（CSS 串/TSX style 对象通用）：`var(--dsw-alias-*, 现值回退)`。 */
export const C = built.c

/** 归一色值常量（SVG presentation attribute 不解析 var() → graph.ts 调色板用）。 */
export const PALETTE = built.palette

/** 新增 token 的 `:root` 定义（仅宿主没有的语义色；⑥ 切值单点改 SPEC 即可）。 */
export const TOKEN_VARS_CSS = `:root{${built.defs.join(';')}}`

/* ═══ ⑥ DeepSeek 视觉档（笔记 §1.3 取值表）：字号阶/间距/圆角/阴影 单点定义 ═══
 * 均为本仓新增变量（宿主 DSW 无同名定义——已核对 harness ui-theme）；
 * brand 蓝已由用户拍板 #4d6bfe 并显式定义（见 SPEC，替换批落地）；
 * brandStrong/brandSoft 已随主色复调为 #2f56e0/#dfe6ff（同色相族派生，见 SPEC 注释）。 */
const FONT_SIZE = { xs: '12px', sm: '13px', md: '14px', lg: '16px', xl: '20px' }
const SPACE = { 1: '4px', 2: '8px', 3: '12px', 4: '16px', 6: '24px' }
const RADIUS = { sm: '6px', md: '8px', lg: '10px', xl: '14px', full: '999px' }
const SHADOW = {
  sm: '0 1px 2px rgba(28,35,51,.04)',
  md: '0 4px 14px rgba(28,35,51,.08)',
  lg: '0 12px 32px rgba(28,35,51,.18)',
}
function defs(map: Record<string, string>, prefix: string): string[] {
  return Object.entries(map).map(([k, v]) => `${prefix}${k}:${v}`)
}
export const TYPE_VARS_CSS = `:root{${[
  ...defs(FONT_SIZE, '--dsw-font-size-'),
  ...defs(SPACE, '--dsw-space-'),
  ...defs(RADIUS, '--dsw-radius-'),
  ...defs(SHADOW, '--dsw-alias-shadow-'),
].join(';')}}`

/**
 * graph.ts SVG 调色板（原值逐项保留 = ① 零视觉 diff；不走 var() 因 SVG 属性不解析）。
 * 与 SPEC 共享的语义色（O1 品牌蓝 / O2 warn 描边 / error / 文字层级）引用 PALETTE 同名键。
 */
export const GRAPH_PALETTE = {
  fillO1: '#ffffff',
  fillO2: '#ffffff',
  fillO3: '#ffffff',
  fillDraft: '#fafafa',
  nodeO1: '#eaf0fb',
  nodeO2: '#fdf3e4',
  nodeO3: '#e8f7ef',
  strokeDraft: '#9ca3af',
  edgeRelation: '#a8b0c3',
  edgeScenarioStep: '#a8b0c3',
  edgeAnchor: '#c4b5a0',
  edgeBehaviorRef: '#7c9cbf',
  edgeScoreRef: '#d4a574',
  edgeExclusionRef: '#c48a8a',
  edgeFeature: '#5b9fd4',
  edgeRef: '#c5cbd6',
  edgeArrow: '#b0b7c3',
  edgeDefault: '#c5cbd6',
  nodeLabelDim: '#9ca3af',
  approveBg: '#ecfdf5',
  rejectBg: '#fef2f2',
} as const
