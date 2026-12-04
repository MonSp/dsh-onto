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
import type {
  AnswerabilityAction,
  AnswerabilityGap,
  AnswerabilityOptions,
  AnswerabilityReport,
  OntologyPackage,
  RuntimeDataset,
} from './types.js'

export type { AnswerabilityAction, AnswerabilityGap, AnswerabilityOptions, AnswerabilityReport }

/** 报告里 coverage 的固定小数位（确定性输出，回放同分）。 */
function ratio(satisfied: number, checked: number): number {
  if (checked === 0) return 1
  return Math.round((satisfied / checked) * 1e4) / 1e4
}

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
  const declared = collectFeatureSources(pkg)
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
      if (typeCount === undefined) return { ok: true }
      // 配方可算性：count/sum 需行为事件；since 需对象时间属性；ratio 递归核验分子/分母
      if (recipe.kind === 'count' || recipe.kind === 'sum') {
        return (opts.dataset?.behaviors ?? []).length > 0
          ? { ok: true }
          : {
              ok: false,
              detail: `配方 ${feat}(${recipe.kind}) 需要行为事件数据，数据中无 behaviors`,
              suggestedAction: 'query-objects',
            }
      }
      if (recipe.kind === 'since') {
        const hasAttr = (opts.dataset?.objects ?? []).some(
          (o) => recipe.attr !== undefined && o.attrs?.[recipe.attr] !== undefined,
        )
        return hasAttr
          ? { ok: true }
          : {
              ok: false,
              detail: `配方 ${feat}(since) 需要对象属性 ${recipe.attr}，数据中未见`,
              suggestedAction: 'query-objects',
            }
      }
      // ratio：分子/分母递归核验可算性（依赖自身不另计 checked——不重复扣分）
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
