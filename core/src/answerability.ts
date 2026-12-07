/**
 * 答前可答性判定（吸收清单 P0-1；参考 Auto Ontology `check_readiness / check_answerable`）：
 * 沿场景卡 inputs、规则 featureSources、O1 对象覆盖度算 coverage——
 * coverage 低于阈值 → 调用方先反问澄清/补数，不进 pipeline。
 *
 * 纯函数、无 IO：只回答「这个包/场景能不能回答」，不做认定（humanReviewRequired 语义不变）。
 * 缺省不改变任何现有入口行为（runScenario 仅在 opts.answerability 给出时执行）。
 * @module @dsh-onto/core/answerability
 */
import { referencedFeatures } from './rules.js'
import { PackageStoreError } from './store.js'
import type {
  AnswerabilityAction,
  AnswerabilityGap,
  AnswerabilityOptions,
  AnswerabilityReport,
  FeatureRecipe,
  OntologyPackage,
  RuntimeDataset,
} from './types.js'

export type { AnswerabilityAction, AnswerabilityGap, AnswerabilityOptions, AnswerabilityReport }

/** 报告里 coverage 的固定小数位（确定性输出，回放同分）。 */
function ratio(satisfied: number, checked: number): number {
  if (checked === 0) return 1
  return Math.round((satisfied / checked) * 1e4) / 1e4
}

/**
 * 收窄圈内规则的 featureSources 并集：特征名 → 声明的 OBJ/REL 目标集。
 * 只取场景收窄后参与运行的规则——圈外规则为同名特征声明的目标不得混入
 * （否则 feature 轴 some 判定被撑大虚高、object 轴被撑大虚低）。
 */
function collectFeatureSources(
  rules: readonly { featureSources?: Record<string, string> }[],
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const rule of rules) {
    for (const [feat, target] of Object.entries(rule.featureSources ?? {})) {
      const set = out.get(feat)
      if (set === undefined) out.set(feat, new Set([target]))
      else set.add(target)
    }
  }
  return out
}

/** 实例字段读取（与 features.ts deriveFeatures 同口径）：直键优先，退回 attrs 袋。 */
function readInstanceField(inst: unknown, key: string): unknown {
  const holder = inst as Record<string, unknown>
  const direct = holder[key]
  if (direct !== undefined) return direct
  const attrs = holder['attrs']
  return attrs !== null && typeof attrs === 'object' ? (attrs as Record<string, unknown>)[key] : undefined
}

/** deriveFeatures 实例过滤同口径（type 精确匹配；attr+equals 同时给出才过滤字段值）。 */
function recipeMatchesFilter(recipe: FeatureRecipe, inst: { type: string }): boolean {
  const filter = recipe.filter
  if (filter?.type !== undefined && inst.type !== filter.type) return false
  if (filter?.attr !== undefined && filter.equals !== undefined) {
    if (readInstanceField(inst, filter.attr) !== filter.equals) return false
  }
  return true
}

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** 日期可解析（since / 带窗 sum 的数据面核验；now 由运行时注入，不在预检面核）。 */
const isParseableDate = (v: unknown): boolean =>
  (typeof v === 'string' || typeof v === 'number') && Number.isFinite(new Date(v).getTime())

/** 数据集内类型实例计数（对象/关系/行为事件三处都算实例）。 */
function countTypes(dataset: RuntimeDataset): Map<string, number> {
  const out = new Map<string, number>()
  const bump = (type: string): void => {
    out.set(type, (out.get(type) ?? 0) + 1)
  }
  for (const o of dataset.objects ?? []) bump(o.type)
  for (const r of dataset.relations ?? []) bump(r.type)
  for (const b of dataset.behaviors ?? []) bump(b.type)
  return out
}

/**
 * 答前可答性判定：逐项核对「场景必填输入 × 规则特征 × O1 对象覆盖度」。
 *
 * - inputs：仅当调用方给出 `inputs`（问题解析出的参数）时计 coverage——缺必填输入 → clarify；
 * - feature：特征须有出处（featureRecipes 配方可算 / featureSources 声明有实例 /
 *   候选 features 已带值）；声明在而数据缺 → query-objects；包内根本没这数据 → clarify；
 * - object：计数特征声明的目标类型——包内未定义 → switch-scenario；数据中无实例 → query-objects。
 *
 * `answerable = coverage >= threshold`（缺省 1 = 全覆盖才可答）。
 */
export function checkAnswerable(
  pkg: OntologyPackage,
  scenarioId: string,
  opts: AnswerabilityOptions = {},
): AnswerabilityReport {
  const threshold = opts.threshold ?? 1
  // 入参形制 fail-loud（与工具面/wire 同口径）：coverage ∈ [0,1]，阈值越界（负值/超 1/非有限）
  // 会把「可答」翻转成恒真/恒假——拒收，不静默夹取谎报可答。
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new PackageStoreError('INVALID_ARGS', `threshold 须为 [0,1] 内有限数，收到: ${String(opts.threshold)}`)
  }
  const question = opts.question
  const scenario = pkg.scenarios.find((s) => s.id === scenarioId)
  const gaps: AnswerabilityGap[] = []
  const head = {
    scenarioId,
    ...(question !== undefined ? { question } : {}),
    threshold,
    requiredInputs: [] as string[],
  }
  if (scenario === undefined) {
    gaps.push({
      kind: 'scenario',
      name: scenarioId,
      detail: `场景不存在: ${scenarioId}`,
      suggestedAction: 'switch-scenario',
    })
    return { ...head, answerable: false, coverage: 0, checked: 1, satisfied: 0, gaps }
  }

  let checked = 0
  let satisfied = 0

  /* ── 1. 场景必填输入（仅调用方给出 inputs 时计 coverage） ── */
  const requiredInputs = scenario.inputs.filter((i) => i.required).map((i) => i.name)
  if (opts.inputs !== undefined) {
    for (const inp of scenario.inputs) {
      if (!inp.required) continue
      checked++
      const v = opts.inputs[inp.name]
      const ok = (typeof v === 'string' && v !== '') || (typeof v === 'number' && Number.isFinite(v))
      if (ok) {
        satisfied++
      } else {
        gaps.push({
          kind: 'input',
          name: inp.name,
          detail: `场景必填输入 ${inp.name} 未提供`,
          suggestedAction: 'clarify',
        })
      }
    }
  }

  /* ── 2/3. 规则特征 + O1 对象覆盖度（按场景收窄后的规则引用面） ── */
  const scRefs = scenario.scoreRefs
  const exRefs = scenario.exclusionRefs
  const scoring = scRefs ? pkg.scoreRules.filter((r) => scRefs.includes(r.id)) : pkg.scoreRules
  const exclusions = exRefs ? pkg.exclusionRules.filter((r) => exRefs.includes(r.id)) : pkg.exclusionRules
  const featNames = new Set<string>()
  for (const rule of [...scoring, ...exclusions]) {
    const expr = 'expression' in rule ? rule.expression : rule.condition
    try {
      for (const f of referencedFeatures(expr)) {
        if (f !== 'tag') featNames.add(f)
      }
    } catch {
      /* 表达式语法错误由 validate 上墙；运行侧跳过扫描（与 scenario.ts 同口径） */
    }
  }
  // 声明面与引用面同圈（收窄整改）：圈外规则的 featureSources 不得混入 coverage 判定
  const declared = collectFeatureSources([...scoring, ...exclusions])
  const recipes = new Map(
    (Array.isArray(pkg.featureRecipes) ? pkg.featureRecipes : []).map((r) => [r.name, r]),
  )
  const typeCount = opts.dataset !== undefined ? countTypes(opts.dataset) : undefined
  const candidateKeys = new Set(
    (opts.dataset?.candidates ?? []).flatMap((c) => Object.keys(c.features ?? {})),
  )

  /** 单特征可得性（不计 checked）：recipe 可算 / 声明源有实例 / 候选已带值。 */
  const featureVerdict = (
    feat: string,
    visiting: ReadonlySet<string>,
  ): { ok: true } | { ok: false; detail: string; suggestedAction: AnswerabilityAction } => {
    if (visiting.has(feat)) {
      return { ok: false, detail: `特征 ${feat} 配方循环依赖`, suggestedAction: 'clarify' }
    }
    const targets = declared.get(feat)
    const recipe = recipes.get(feat)
    if (recipe !== undefined) {
      /* 形制核验（与 deriveFeatures 的 SKIP 同口径，不依赖数据）：形制坏 = 包内配方配置问题 */
      if (recipe.kind === 'count' || recipe.kind === 'sum') {
        if (recipe.source !== 'behaviors') {
          return {
            ok: false,
            detail: `配方 ${feat}(${recipe.kind}) 形制不合法：source 须为 behaviors（derive 侧直接 SKIP）`,
            suggestedAction: 'clarify',
          }
        }
        if (recipe.kind === 'sum' && (typeof recipe.attr !== 'string' || recipe.attr === '')) {
          return {
            ok: false,
            detail: `配方 ${feat}(sum) 形制不合法：未声明数值属性 attr（derive 侧直接 SKIP）`,
            suggestedAction: 'clarify',
          }
        }
      }
      if (recipe.kind === 'since' && (typeof recipe.attr !== 'string' || recipe.attr === '')) {
        return {
          ok: false,
          detail: `配方 ${feat}(since) 形制不合法：未声明时间属性 attr（derive 侧直接 SKIP）`,
          suggestedAction: 'clarify',
        }
      }
      // ratio：分子/分母递归核验可算性（依赖自身不另计 checked——不重复扣分）
      if (recipe.kind === 'ratio') {
        for (const dep of [recipe.num, recipe.den]) {
          if (dep === undefined || dep === '') {
            return { ok: false, detail: `配方 ${feat}(ratio) 未声明分子/分母（num/den）`, suggestedAction: 'clarify' }
          }
          const inner = featureVerdict(dep, new Set([...visiting, feat]))
          if (!inner.ok) {
            return {
              ok: false,
              detail: `配方 ${feat}(ratio) 的分子/分母不可算：${inner.detail}`,
              suggestedAction: inner.suggestedAction,
            }
          }
        }
        return { ok: true }
      }
      if (typeCount === undefined) return { ok: true }
      /* 数据面（与 deriveFeatures 的数据级 SKIP 同口径）：count/sum 需行为事件；sum 匹配事件
       * 缺数值 attr / 带窗坏时刻 → derive 整候选 SKIP（fail-closed 不落 0），预检不虚高；
       * since 需可解析日期（坏日期 → SKIP）。 */
      if (recipe.kind === 'count' || recipe.kind === 'sum') {
        if ((opts.dataset?.behaviors ?? []).length === 0) {
          return {
            ok: false,
            detail: `配方 ${feat}(${recipe.kind}) 需要行为事件数据，数据中无 behaviors`,
            suggestedAction: 'query-objects',
          }
        }
        if (recipe.kind === 'sum') {
          const attr = recipe.attr as string
          const candRefs = new Set((opts.dataset?.candidates ?? []).map((c) => c.objectRef))
          const bad = (opts.dataset?.behaviors ?? []).find(
            (b) =>
              (candRefs.has(b.anchorRef) || candRefs.has(b.objectRef))
              && recipeMatchesFilter(recipe, b)
              && (!isFiniteNumber(readInstanceField(b, attr))
                || (recipe.windowHours !== undefined
                  && !isParseableDate(readInstanceField(b, recipe.timeField ?? 'occurredAt')))),
          )
          if (bad !== undefined) {
            return {
              ok: false,
              detail: `配方 ${feat}(sum) 的匹配行为事件缺数值属性 ${attr}${recipe.windowHours !== undefined ? '或时刻不可解析' : ''}（derive 侧 SKIP，不落 0）`,
              suggestedAction: 'query-objects',
            }
          }
        }
        return { ok: true }
      }
      if (recipe.kind === 'since') {
        const attr = recipe.attr as string
        const values = (opts.dataset?.objects ?? []).map((o) => o.attrs?.[attr])
        return values.some((v) => isParseableDate(v))
          ? { ok: true }
          : {
              ok: false,
              detail: `配方 ${feat}(since) 需要对象属性 ${attr} 为可解析日期，数据中${values.some((v) => v !== undefined) ? '属性值不可解析' : '未见'}（derive 侧 SKIP）`,
              suggestedAction: 'query-objects',
            }
      }
      return { ok: true }
    }
    if (targets !== undefined) {
      if (typeCount === undefined) return { ok: true }
      const hasInst = [...targets].some((t) => (typeCount.get(t) ?? 0) > 0)
      return hasInst
        ? { ok: true }
        : {
            ok: false,
            detail: `声明源 ${[...targets].join('/')} 在数据中无实例`,
            suggestedAction: 'query-objects',
          }
    }
    if (typeCount !== undefined && candidateKeys.has(feat)) return { ok: true }
    return {
      ok: false,
      detail: `特征 ${feat} 无声明来源（featureSources/featureRecipes 均未声明），包里没有该数据`,
      suggestedAction: 'clarify',
    }
  }

  for (const feat of featNames) {
    checked++
    const v = featureVerdict(feat, new Set())
    if (v.ok) {
      satisfied++
    } else {
      gaps.push({ kind: 'feature', name: feat, detail: v.detail, suggestedAction: v.suggestedAction })
    }
  }

  const objTypes = new Set<string>()
  for (const feat of featNames) {
    for (const t of declared.get(feat) ?? []) objTypes.add(t)
  }
  for (const type of objTypes) {
    checked++
    const defined =
      pkg.objects.some((o) => o.id === type)
      || pkg.relations.some((r) => r.id === type)
      || pkg.behaviors.some((b) => b.id === type)
    if (!defined) {
      gaps.push({
        kind: 'object',
        name: type,
        detail: `对象/关系类型 ${type} 未在包内定义`,
        suggestedAction: 'switch-scenario',
      })
      continue
    }
    if (typeCount !== undefined && (typeCount.get(type) ?? 0) === 0) {
      gaps.push({
        kind: 'object',
        name: type,
        detail: `数据中没有 ${type} 的实例`,
        suggestedAction: 'query-objects',
      })
      continue
    }
    satisfied++
  }

  const coverage = ratio(satisfied, checked)
  return {
    ...head,
    answerable: coverage >= threshold,
    coverage,
    checked,
    satisfied,
    requiredInputs,
    gaps,
  }
}
