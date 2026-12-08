/**
 * 特征投影与派生（subgraph-expansion S4）：把「对象 attrs → 候选 features」的投影
 * 与确定性派生特征（since/count/sum/ratio）从接入示例脚本升格为 core 纯函数。
 *
 * 纯函数、无 IO；A-7：`now` 由调用方经配方注入，本模块禁止 `new Date()` 无参调用。
 * 派生值写入 features 后即参与打分/排除（与 PR#17「可回算特征写入 features」口径一致）。
 * @module @dsh-onto/core/features
 */
import type {
  FeatureOverride,
  FeatureRecipe,
  FeatureSourceRecord,
  OntologyPackage,
  PackageStatus,
  RuntimeBehaviorInstance,
  RuntimeCandidate,
  RuntimeDataset,
  RuntimeRelationInstance,
} from './types.js'
import { PackageStoreError } from './store.js'

export type { FeatureOverride, FeatureRecipe, FeatureSourceRecord }

/** 单配方对该候选算不出值时的哨兵。 */
const SKIP = Symbol('skip')

/** 包内全部规则的 featureSources 并集：特征名 → 声明的 OBJ/REL 目标集。 */
function collectFeatureSources(pkg: OntologyPackage): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const rule of [...pkg.scoreRules, ...pkg.exclusionRules]) {
    for (const [feat, target] of Object.entries(rule.featureSources ?? {})) {
      const set = out.get(feat)
      if (set === undefined) out.set(feat, new Set([target]))
      else set.add(target)
    }
  }
  return out
}

/**
 * 按 featureSources 声明把对象 attrs 投影进候选 features。
 * 事实优先（可信取数 T1.1）：属性是特征的定义来源，调用方同名预置值一律被
 * 对象事实覆盖并记入 `overrides`——调用方不得经由预置特征改写业务判断。
 * 类型不匹配 / 属性缺失 / 非 number|string 值 → 不写入（预置值保留但无事实依据）；
 * `projected[].keys` 只记成功写入的键（缺口 = 声明集 − keys，供上层转 pendingChecks）。
 * `sources`（R5）：逐候选逐键记录来源状态——声明源缺失的预置值记 `unverified-caller`，
 * 不得伪装为可复算事实。
 */
export function projectFeatures(
  pkg: OntologyPackage,
  dataset: RuntimeDataset,
  candidates: RuntimeCandidate[],
): {
  candidates: RuntimeCandidate[]
  projected: Array<{ candidateId: string; keys: string[] }>
  overrides: FeatureOverride[]
  sources: FeatureSourceRecord[]
} {
  const sources = collectFeatureSources(pkg)
  const objectsById = new Map(dataset.objects.map((o) => [o.id, o]))
  const out: RuntimeCandidate[] = []
  const projected: Array<{ candidateId: string; keys: string[] }> = []
  const overrides: FeatureOverride[] = []
  const sourceRecords: FeatureSourceRecord[] = []
  const trusted = dataset.provenance === 'connector'
  for (const cand of candidates) {
    const keys: string[] = []
    const obj = objectsById.get(cand.objectRef)
    if (obj !== undefined && sources.size > 0) {
      let features: Record<string, number | string> | undefined
      for (const [feat, targets] of sources) {
        if (!targets.has(obj.type)) {
          // 声明目标类型不覆盖本候选对象 → 预置值无事实依据（类型不匹配同缺源）
          if (cand.features[feat] !== undefined) {
            sourceRecords.push({
              candidateId: cand.candidateId,
              key: feat,
              source: 'unverified-caller',
              declared: true,
              detail: `声明源 ${[...targets].join('/')} 与对象类型 ${obj.type} 不匹配`,
            })
          }
          continue
        }
        const v = obj.attrs?.[feat]
        if (typeof v !== 'number' && typeof v !== 'string') {
          if (cand.features[feat] !== undefined) {
            sourceRecords.push({
              candidateId: cand.candidateId,
              key: feat,
              source: 'unverified-caller',
              declared: true,
              detail: `声明源缺失（${[...targets].join('/')} 无可用属性 ${feat}），保留调用方值`,
            })
          }
          continue
        }
        const prior = cand.features[feat]
        if (prior !== undefined && prior !== v) {
          overrides.push({ candidateId: cand.candidateId, key: feat, caller: prior, fact: v })
        }
        features ??= { ...cand.features }
        features[feat] = v
        keys.push(feat)
        sourceRecords.push({
          candidateId: cand.candidateId,
          key: feat,
          source: trusted ? 'connector' : 'object-fact',
          declared: true,
          detail: `对象投影 ${[...targets].join('/')}.${feat}`,
        })
      }
      out.push(features === undefined ? cand : { ...cand, features })
    } else {
      out.push(cand)
    }
    // 来源未声明的调用方值（旧输入面）：留痕但不构成伪装
    const declaredKeys = new Set([...sources.keys()])
    for (const key of Object.keys(cand.features)) {
      if (declaredKeys.has(key)) continue
      sourceRecords.push({
        candidateId: cand.candidateId,
        key,
        source: 'unverified-caller',
        declared: false,
        detail: '来源未声明（未启用 featureSources 投影契约的外部输入）',
      })
    }
    projected.push({ candidateId: cand.candidateId, keys })
  }
  return { candidates: out, projected, overrides, sources: sourceRecords }
}

/** since 配方：now − Date(attr) 小时数（round 0.1）；缺 now/坏日期/负值 → SKIP。 */
function computeSince(
  recipe: FeatureRecipe,
  cand: RuntimeCandidate,
  objectsById: Map<string, { attrs: Record<string, unknown> }>,
): number | typeof SKIP {
  if (typeof recipe.attr !== 'string' || typeof recipe.now !== 'string') return SKIP
  const obj = objectsById.get(cand.objectRef)
  if (obj === undefined) return SKIP
  const raw = obj.attrs?.[recipe.attr]
  if (typeof raw !== 'string' && typeof raw !== 'number') return SKIP
  const at = new Date(raw).getTime()
  const now = new Date(recipe.now).getTime()
  if (!Number.isFinite(at) || !Number.isFinite(now)) return SKIP
  const ms = now - at
  if (ms < 0) return SKIP
  return Math.round((ms / 36e5) * 10) / 10
}

/** 实例字段读取：直键优先，退回 attrs 袋（事件属性经 attrMap 落 attrs）。 */
function readInstanceField(
  inst: RuntimeBehaviorInstance | RuntimeRelationInstance,
  key: string,
): unknown {
  const holder = inst as unknown as Record<string, unknown>
  const direct = holder[key]
  if (direct !== undefined) return direct
  const attrs = holder['attrs']
  return attrs !== null && typeof attrs === 'object' ? (attrs as Record<string, unknown>)[key] : undefined
}

/** count 配方：候选 objectRef 关联行为事件（anchorRef/objectRef）的匹配实例计数——
 * 统计只挂行为事件（O2 发生记录）；关系是稳定结构（O1），不作流水账统计。 */
function computeCount(
  recipe: FeatureRecipe,
  cand: RuntimeCandidate,
  dataset: RuntimeDataset,
): number | typeof SKIP {
  if (recipe.source !== 'behaviors') return SKIP
  const filter = recipe.filter
  const match = (linked: boolean, inst: RuntimeBehaviorInstance): boolean => {
    if (!linked) return false
    if (filter?.type !== undefined && inst.type !== filter.type) return false
    if (filter?.attr !== undefined && filter.equals !== undefined) {
      if (readInstanceField(inst, filter.attr) !== filter.equals) return false
    }
    return true
  }
  let n = 0
  for (const b of dataset.behaviors ?? []) {
    if (match(b.anchorRef === cand.objectRef || b.objectRef === cand.objectRef, b)) n++
  }
  return n
}

/**
 * sum 配方：行为事件（O2 发生记录）数值属性求和——统计挂事件，不挂稳定关系。
 * 可选时间窗（windowHours，相对注入 now 的闭窗 [now−w, now]，事件时刻读 timeField 缺省 occurredAt）。
 * 缺 now / 坏时刻 / 未来时刻 / 匹配事件缺数值 → SKIP（fail-closed，不静默落 0）。
 */
function computeSum(
  recipe: FeatureRecipe,
  cand: RuntimeCandidate,
  dataset: RuntimeDataset,
): number | typeof SKIP {
  if (recipe.source !== 'behaviors' || typeof recipe.attr !== 'string' || recipe.attr === '') return SKIP
  const windowed = recipe.windowHours !== undefined
  let fromMs = 0
  let nowMs = 0
  if (windowed) {
    if (typeof recipe.windowHours !== 'number' || !Number.isFinite(recipe.windowHours) || recipe.windowHours <= 0) return SKIP
    if (typeof recipe.now !== 'string') return SKIP
    nowMs = new Date(recipe.now).getTime()
    if (!Number.isFinite(nowMs)) return SKIP
    fromMs = nowMs - recipe.windowHours * 36e5
  }
  const filter = recipe.filter
  let total = 0
  for (const b of dataset.behaviors ?? []) {
    if (!(b.anchorRef === cand.objectRef || b.objectRef === cand.objectRef)) continue
    if (filter?.type !== undefined && b.type !== filter.type) continue
    if (filter?.attr !== undefined && filter.equals !== undefined && readInstanceField(b, filter.attr) !== filter.equals) continue
    if (windowed) {
      const raw = readInstanceField(b, recipe.timeField ?? 'occurredAt')
      if (typeof raw !== 'string' && typeof raw !== 'number') return SKIP
      const t = new Date(raw).getTime()
      if (!Number.isFinite(t) || t > nowMs) return SKIP
      if (t < fromMs) continue
    }
    const raw = readInstanceField(b, recipe.attr)
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return SKIP
    total += raw
  }
  return Math.round(total * 100) / 100
}

/** ratio 配方：num/den；非有限数、0 分母、den < minDen → SKIP。 */
function computeRatio(recipe: FeatureRecipe, cand: RuntimeCandidate): number | typeof SKIP {
  if (typeof recipe.num !== 'string' || typeof recipe.den !== 'string') return SKIP
  const num = cand.features[recipe.num]
  const den = cand.features[recipe.den]
  if (typeof num !== 'number' || typeof den !== 'number') return SKIP
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return SKIP
  if (recipe.minDen !== undefined && den < recipe.minDen) return SKIP
  return num / den
}

/**
 * 按配方派生特征写入候选 features（配方顺序生效，后续配方可见先前写入）。
 * 派生写入以配方计算值为准（配方即显式意图）；覆盖同名预置值时记入 `overrides`
 * （可信取数 T1.1：与 projectFeatures 同一事实优先口径）。
 * `now` 必须由配方注入：同输入两次运行逐字节一致（验收 3 / A-7）。
 * `sources`（R5）：记录实际输入与计算条件——ratio 的 num/den 上游未核实时
 * 状态沿依赖链传播为 `unverified-caller`；上游缺失（SKIP）而保留调用方值时同样显式降级。
 * `prior`：先前来源记录（投影/前序配方），供 ratio 依赖链判定。
 */
export function deriveFeatures(
  candidates: RuntimeCandidate[],
  dataset: RuntimeDataset,
  recipes: FeatureRecipe[],
  prior: FeatureSourceRecord[] = [],
): { candidates: RuntimeCandidate[]; derived: string[]; overrides: FeatureOverride[]; sources: FeatureSourceRecord[] } {
  const objectsById = new Map(dataset.objects.map((o) => [o.id, o]))
  let list = candidates
  const derived: string[] = []
  const overrides: FeatureOverride[] = []
  const sourceRecords: FeatureSourceRecord[] = []
  const pushed = new Set<string>()
  const trusted = dataset.provenance === 'connector'
  // 依赖链状态：candidateId|key → 来源状态（先前记录 + 本轮写入）
  const status = new Map<string, FeatureSourceRecord>()
  for (const r of prior) status.set(`${r.candidateId}|${r.key}`, r)
  for (const recipe of recipes) {
    if (typeof recipe.name !== 'string' || recipe.name === '') continue
    let wrote = false
    list = list.map((cand) => {
      let value: number | typeof SKIP
      if (recipe.kind === 'since') value = computeSince(recipe, cand, objectsById)
      else if (recipe.kind === 'count') value = computeCount(recipe, cand, dataset)
      else if (recipe.kind === 'sum') value = computeSum(recipe, cand, dataset)
      else if (recipe.kind === 'ratio') value = computeRatio(recipe, cand)
      else value = SKIP
      if (value === SKIP) {
        // 上游缺失 → 不写入；若调用方预置了同名值，不得伪装为派生事实
        if (cand.features[recipe.name] !== undefined) {
          const rec: FeatureSourceRecord = {
            candidateId: cand.candidateId,
            key: recipe.name,
            source: 'unverified-caller',
            declared: true,
            detail: `配方 ${recipe.name}(${recipe.kind}) 缺输入未写入，保留调用方值`,
          }
          sourceRecords.push(rec)
          status.set(`${cand.candidateId}|${recipe.name}`, rec)
        }
        return cand
      }
      wrote = true
      const priorVal = cand.features[recipe.name]
      if (priorVal !== undefined && priorVal !== value) {
        overrides.push({ candidateId: cand.candidateId, key: recipe.name, caller: priorVal, fact: value })
      }
      // 来源状态：ratio 沿依赖链传播；since/count/sum 看数据供数身份
      const filterEq =
        recipe.filter?.attr !== undefined && recipe.filter?.equals !== undefined
          ? `,filter=${recipe.filter.attr}=${String(recipe.filter.equals)}`
          : ''
      let rec: FeatureSourceRecord
      if (recipe.kind === 'ratio') {
        const numRec = status.get(`${cand.candidateId}|${String(recipe.num)}`)
        const denRec = status.get(`${cand.candidateId}|${String(recipe.den)}`)
        // 上游无来源记录（如直调 prior 缺省）＝不可复算（fail-closed），不得误标 derived
        const upstreamUnverified =
          numRec === undefined
          || denRec === undefined
          || numRec.source === 'unverified-caller'
          || denRec.source === 'unverified-caller'
        rec = {
          candidateId: cand.candidateId,
          key: recipe.name,
          source: upstreamUnverified ? 'unverified-caller' : 'derived',
          declared: true,
          detail:
            `ratio(num=${String(recipe.num)},den=${String(recipe.den)})`
            + (upstreamUnverified ? ' 上游未核实' : ''),
        }
      } else {
        rec = {
          candidateId: cand.candidateId,
          key: recipe.name,
          source: trusted ? 'connector' : 'derived',
          declared: true,
          detail:
            recipe.kind === 'since'
              ? `since(attr=${String(recipe.attr)},now=${String(recipe.now)})`
              : recipe.kind === 'sum'
                ? `sum(attr=${String(recipe.attr)},source=${String(recipe.source)}`
                  + `${recipe.filter?.type !== undefined ? `,type=${recipe.filter.type}` : ''}`
                  + filterEq
                  + `${recipe.windowHours !== undefined ? `,windowHours=${recipe.windowHours},timeField=${String(recipe.timeField ?? 'occurredAt')},now=${String(recipe.now)}` : ''})`
                : `count(source=${String(recipe.source)}${recipe.filter?.type !== undefined ? `,type=${recipe.filter.type}` : ''}${filterEq})`,
        }
      }
      sourceRecords.push(rec)
      status.set(`${cand.candidateId}|${recipe.name}`, rec)
      return { ...cand, features: { ...cand.features, [recipe.name]: value } }
    })
    if (wrote && !pushed.has(recipe.name)) {
      pushed.add(recipe.name)
      derived.push(recipe.name)
    }
  }
  return { candidates: list, derived, overrides, sources: sourceRecords }
}

/**
 * 特征来源推断（R5，prep 未启用投影/派生时的入口口径）：
 * 对照 featureSources 声明与对象事实、配方名，逐候选逐键推断来源状态——
 * 声明源缺失的预置值不得伪装为可复算事实；来源未声明的旧输入面只留痕。
 */
export function inferFeatureSources(
  pkg: OntologyPackage,
  dataset: RuntimeDataset,
  candidates: RuntimeCandidate[],
): FeatureSourceRecord[] {
  const declared = collectFeatureSources(pkg)
  const recipeNames = new Set(
    (Array.isArray(pkg.featureRecipes) ? pkg.featureRecipes : []).map((r) => r.name),
  )
  const objectsById = new Map(dataset.objects.map((o) => [o.id, o]))
  const trusted = dataset.provenance === 'connector'
  const out: FeatureSourceRecord[] = []
  for (const cand of candidates) {
    const obj = objectsById.get(cand.objectRef)
    for (const [key, value] of Object.entries(cand.features)) {
      const targets = declared.get(key)
      if (targets !== undefined) {
        const fact = obj !== undefined && targets.has(obj.type) ? obj.attrs?.[key] : undefined
        if (typeof fact === 'number' || typeof fact === 'string') {
          if (fact === value) {
            out.push({
              candidateId: cand.candidateId,
              key,
              source: trusted ? 'connector' : 'object-fact',
              declared: true,
              detail: `对象投影 ${[...targets].join('/')}.${key}`,
            })
            continue
          }
          // 值与对象事实不符（篡改面）：不得标 object-fact——formal 按无依据剔除、
          // 不参与计算；审计仍按篡改口径报不符（双重防线上墙）
          out.push({
            candidateId: cand.candidateId,
            key,
            source: 'unverified-caller',
            declared: true,
            detail: `对象投影 ${[...targets].join('/')}.${key}（值与对象事实不符，不得视为可复算事实；审计报篡改）`,
          })
          continue
        }
        out.push({
          candidateId: cand.candidateId,
          key,
          source: 'unverified-caller',
          declared: true,
          detail: `声明源缺失（${[...targets].join('/')} 无可用属性 ${key}），保留调用方值`,
        })
        continue
      }
      if (recipeNames.has(key)) {
        out.push({
          candidateId: cand.candidateId,
          key,
          source: 'unverified-caller',
          declared: true,
          detail: `配方 ${key} 未执行（prep 未启用），调用方值不得视为派生事实`,
        })
        continue
      }
      out.push({
        candidateId: cand.candidateId,
        key,
        source: 'unverified-caller',
        declared: false,
        detail: '来源未声明（未启用 featureSources 投影契约的外部输入）',
      })
    }
  }
  return out
}

/* ───────────────── 元素变更影响面（吸收清单 P2 可落地） ─────────────────
 * featureSources 反向索引 → 「哪些 rule 引用了该特征/元素 → 哪些已签发包包含」。
 * 纯函数、无 IO；包集合由调用方（CLI 装载 / wire）传入。改 target 时：ISSUED 包只读，
 * 须 fork 新版本后改；未签发包可直接改——影响面据此分流（ISSUED 只读不变式不破）。
 */

/** 命中引用的位面：featureSources 声明 / 表达式标识符 / 排除条件标识符。 */
export type ImpactVia = 'featureSources' | 'expression' | 'condition'

export interface ImpactRuleRef {
  /** name@version。 */
  package: string
  status: PackageStatus
  ruleId: string
  ruleKind: 'score' | 'exclusion'
  /** 该 rule 经哪些位面引用 target（去重，稳定序）。 */
  via: ImpactVia[]
}

export interface ChangeImpact {
  target: string
  /** 引用 target 的规则（按 package+ruleId 稳定排序）。 */
  rules: ImpactRuleRef[]
  /** 含引用规则且已 ISSUED 的包（改 target 须 fork 新版本）。 */
  issuedPackages: string[]
  /** 含引用规则但未 ISSUED 的包（DRAFT/IN_REVIEW，可直接改）。 */
  draftPackages: string[]
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** target 作为整标识符（不被 [A-Za-z0-9_] 字符夹住）出现在 text 中。 */
function hasToken(text: string, target: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(target)}(?![A-Za-z0-9_])`).test(text)
}

/**
 * 变更影响查询：给定特征名 / 元素 ID（OBJ-* / REL-* 或 OBJ.attr），返回引用它的规则与
 * 受影响的已签发/未签发包。引用判定看 featureSources 的键（特征名）与值（OBJ/REL 源），
 * 以及规则表达式 / 排除条件里以整标识符出现的 target（特征名或属性位）。
 */
export function changeImpact(target: string, packages: readonly OntologyPackage[]): ChangeImpact {
  const t = target.trim()
  // 空 target 显式拒绝：hasToken 的空串正则会在任何相邻双非标识符处命中，
  // 含运算符空格的表达式会全量误报——影响面查询不做"空查询=查全部"。
  if (t === '') {
    throw new PackageStoreError('INVALID_ARGS', 'changeImpact: target 须为非空字符串')
  }
  const rules: ImpactRuleRef[] = []
  for (const pkg of packages) {
    const pkgId = `${pkg.meta.name}@${pkg.meta.version}`
    const status = pkg.meta.status
    const scan = (
      rule: { id: string; featureSources?: Record<string, string> },
      kind: 'score' | 'exclusion',
      expr: string | undefined,
      cond: string | undefined,
    ): void => {
      const via = new Set<ImpactVia>()
      for (const [feat, src] of Object.entries(rule.featureSources ?? {})) {
        if (feat === t || src === t) via.add('featureSources')
      }
      if (expr !== undefined && hasToken(expr, t)) via.add('expression')
      if (cond !== undefined && hasToken(cond, t)) via.add('condition')
      if (via.size > 0) {
        rules.push({
          package: pkgId,
          status,
          ruleId: rule.id,
          ruleKind: kind,
          via: [...via].sort(),
        })
      }
    }
    for (const r of pkg.scoreRules) scan(r, 'score', r.expression, undefined)
    for (const r of pkg.exclusionRules) scan(r, 'exclusion', undefined, r.condition)
  }
  // 确定性排序：码点序（同 issuedPackages/draftPackages 口径，不依赖 ICU locale）
  rules.sort((a, b) => {
    const x = a.package + '|' + a.ruleId
    const y = b.package + '|' + b.ruleId
    return x < y ? -1 : x > y ? 1 : 0
  })
  const touched = new Map<string, PackageStatus>()
  for (const r of rules) touched.set(r.package, r.status)
  const issuedPackages = [...touched.entries()].filter(([, s]) => s === 'ISSUED').map(([p]) => p).sort()
  const draftPackages = [...touched.entries()].filter(([, s]) => s !== 'ISSUED').map(([p]) => p).sort()
  return { target: t, rules, issuedPackages, draftPackages }
}
