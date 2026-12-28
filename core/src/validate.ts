/**
 * 校验器（规范 §7）：引用闭合 / 属性可解析 / 权重合计 / 字典可解析 / 事件不进 Schema；
 * warn：ID 未被引用（AGT-/AUD-/TOOL- 豁免）；info：覆盖统计。
 * 质量分 = clamp(0, 100, 100 - 10×errors - 2×warnings)。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { extractAttrRefs, parseAttrRef, parseIdType, UNREFERENCED_EXEMPT_PREFIXES } from './ids.js'
import { referencedFeatures, validateExpression } from './rules.js'
import { canonicalJson } from './runstore.js'
import { checkSourceMapsStatic } from './sourcemap.js'
import { listSourceFiles, loadPackage, packageKnowledgeOf, readPackageMeta, PackageStoreError, QUALITY_REPORT_FILE } from './store.js'
import { buildKnowledgeDualReport, knowledgeFromIds, resolveKnowledgeBinding } from './knowledge-ref.js'
import { derivePackage } from './derive.js'
import { verifyDerived } from './loadgate.js'
import type {
  ElementCertification,
  KnowledgeResolution,
  OntologyPackage,
  QualityReport,
  SkeletonRecord,
  ValidationIssue,
} from './types.js'
import { validateReportSurface } from './surface.js'
import { loadYaml } from './yamlio.js'

const WEIGHT_SUM_TOLERANCE = 1e-6

/* ═══════════════════════════════════════════════════════════════════════════
 * 元素级认证（吸收清单 P0-3；参考 Auto Ontology Certification）
 * ═══════════════════════════════════════════════════════════════════════════ */

/** 认证人非人工的词面（与 store.ts issuedBy 拒绝口径同源）。 */
// 词边界（非全串锚定）：llm-bot / agent-x / 张三-agent 等复合自称同拒；连续词段人名
//（aimei/botao）不误伤，但独立词段人名（"Ai Wang" 里的 Ai）也会被拒——fail-closed
// 方向接受（宁拒不放），正当人名被拒时改用无歧义署名。
const NON_HUMAN_CERTIFIER = /\b(agent|llm|ai|bot|system)\b/i

/** 元素内容指纹：元素去掉 certification 后的 sha256（键序稳定，同内容同指纹）。 */
export function elementDigest(element: unknown): string {
  const { certification: _ignored, ...rest } = (element ?? {}) as Record<string, unknown>
  return createHash('sha256').update(canonicalJson(rest)).digest('hex')
}

/**
 * 盖章（吸收清单 P0-3）：返回带 certification 的新元素（不改入参）。
 * `by` 必须是人工身份（agent/llm 拒绝——认定在人工红线同口径）。
 */
export function certifyElement<T extends object>(
  element: T,
  by: string,
  opts?: { at?: string; note?: string },
): T {
  const who = typeof by === 'string' ? by.trim() : ''
  if (who === '' || NON_HUMAN_CERTIFIER.test(who)) {
    throw new PackageStoreError('CERT_BY_AGENT', '认证人缺失或非人工（agent/llm 不得认证——认定在人工）')
  }
  const cert: ElementCertification = {
    by: who,
    at: opts?.at ?? new Date().toISOString(),
    digest: elementDigest(element),
    ...(opts?.note !== undefined ? { note: opts.note } : {}),
  }
  return { ...element, certification: cert }
}

export type CertificationStatus = 'none' | 'certified' | 'stale'

/**
 * 认证状态：digest 与当前内容一致 = certified；元素被编辑过 = stale（认证自动失效，
 * 视同草稿）；无认证位 = none。
 */
export function certificationStatusOf(element: { certification?: ElementCertification }): CertificationStatus {
  const cert = element.certification
  if (cert === undefined) return 'none'
  return cert.digest === elementDigest(element) ? 'certified' : 'stale'
}

/** 包级认证制度是否启用（任一对象/规则/模板带认证位即启用；旧包未启用 = 现状口径）。 */
export function certificationRegimeActive(pkg: OntologyPackage): boolean {
  return [...pkg.objects, ...pkg.scoreRules, ...pkg.exclusionRules, ...pkg.skillTemplates].some(
    (el) => (el as { certification?: ElementCertification }).certification !== undefined,
  )
}

/** 认证三态聚合（二轮深比增补，Auto Ontology `_certification` rollup 口径）。 */
export type CertificationRollup = 'certified' | 'partial' | 'pending'

export interface CertificationRollupResult {
  status: CertificationRollup
  /** digest 一致的有效认证数（stale/none 不计——编辑即失效视同草稿）。 */
  certified: number
  /** 计入聚合的元素总数（visibility 过滤后）。 */
  total: number
}

/**
 * 认证三态聚合（单点实现，Auto Ontology `dal/terms.py` `_certification` 同口径）：
 * 全部 certified → 'certified'；零认证 → 'pending'；其余 → 'partial'。
 * **可见性感知徽章**（Auto Ontology 口径："徽章不得反映调用方无权看见的属性"）：
 * 传 `visible` 谓词时只聚合可见元素——他人所见的认证进度不含未授权元素。
 * stale（CERT_STALE，编辑即失效）计作未认证。
 */
export function certificationRollup(
  elements: ReadonlyArray<{ id?: string; certification?: ElementCertification }>,
  opts?: { visible?: (element: { id?: string; certification?: ElementCertification }, index: number) => boolean },
): CertificationRollupResult {
  const visible = opts?.visible
  let certified = 0
  let total = 0
  elements.forEach((el, i) => {
    if (visible !== undefined && !visible(el, i)) return
    total++
    if (certificationStatusOf(el) === 'certified') certified++
  })
  return {
    status: total > 0 && certified === total ? 'certified' : certified === 0 ? 'pending' : 'partial',
    certified,
    total,
  }
}

/** 包内四面元素（对象/打分/排除/模板）的认证三态聚合入口。 */
export function packageCertificationRollup(
  pkg: OntologyPackage,
  opts?: { visible?: (element: { id?: string; certification?: ElementCertification }, index: number) => boolean },
): CertificationRollupResult {
  return certificationRollup(
    [...pkg.objects, ...pkg.scoreRules, ...pkg.exclusionRules, ...pkg.skillTemplates],
    opts,
  )
}

/** 元素级认证状态面（徽章上墙单点口径）：四面逐元素三态；stale 带原认证人供回溯。 */
export interface ElementCertificationState {
  id: string
  status: CertificationStatus
  by?: string
  at?: string
  note?: string
}

/**
 * 包内四面元素的逐条认证状态（certified/stale/none，`certificationStatusOf` 单点口径——
 * 客户端不得自算 digest 双实现）。visible 谓词与 `certificationRollup` 同口径：
 * 可见性感知徽章只反映调用方可见元素（Auto Ontology 口径）。
 */
export function packageCertificationStates(
  pkg: OntologyPackage,
  opts?: { visible?: (element: { id?: string; certification?: ElementCertification }, index: number) => boolean },
): ElementCertificationState[] {
  const out: ElementCertificationState[] = []
  const faces = [...pkg.objects, ...pkg.scoreRules, ...pkg.exclusionRules, ...pkg.skillTemplates]
  faces.forEach((el, i) => {
    const e = el as { id?: string; certification?: ElementCertification }
    if (opts?.visible !== undefined && !opts.visible(e, i)) return
    const cert = e.certification
    out.push({
      id: e.id ?? '',
      status: certificationStatusOf(e),
      ...(cert !== undefined
        ? { by: cert.by, at: cert.at, ...(cert.note !== undefined ? { note: cert.note } : {}) }
        : {}),
    })
  })
  return out
}

/**
 * 调用方可见认证元素面（断链⑨，吸收 P1-4 授权切片；Auto Ontology `_certification(table_ids)`
 * all-or-nothing 同判）：`dataScope.objectTypes` 类型白名单 → 认证四面可见元素 id 集。
 * 返回 null = 不限域（全见，现状行为不变）。裁剪口径：
 * - 对象元素：id 即类型 id，白名单内才可见；
 * - 打分/排除规则：featureSources 引用类型 all-or-nothing——引用类型（REL-* 按触碰边两端
 *   展开，P1-4「触碰边」同判）全部在白名单内才可见；不触类型的全局规则在白名单非空时可见；
 *   外部/不可判引用（externalRefs 声明的 REL-*、悬空键）**不可判不放行**——fail-closed
 *   判不可见（授权切片宁拒不放，与外部 OBJ-* 分支同口径）；
 * - 技能模板：weights 键 → 打分规则传递闭包，按其类型面同判；外部/悬空规则键同 fail-closed；
 * - 白名单 `[]` = 拒一切（两态防混淆，与 BusinessDataScope 同判）。
 */
export function visibleElementIdsForScope(
  pkg: OntologyPackage,
  objectTypes: string[] | undefined,
): Set<string> | null {
  if (objectTypes === undefined) return null
  const allow = new Set(objectTypes)
  // featureSource 值闭合到 OBJ-* / REL-*；属性段/实例段归一到类型段
  const typeSeg = (ref: string): string => ref.split(/[.:]/, 1)[0]
  const relEnds = new Map(pkg.relations.map((r) => [r.id, [r.from, r.to]] as const))
  const ruleFace = (el: { featureSources?: Record<string, string> }): Set<string> => {
    const face = new Set<string>()
    for (const ref of Object.values(el.featureSources ?? {})) {
      const t = typeSeg(String(ref))
      // 外部/未知 REL-* 无触碰边可展开 → 以自身 id 入面（白名单恒不含 REL id → 不可见，
      // fail-closed：不可判不放行，不得回退空面冒充「不触类型」全局规则）
      if (t.startsWith('REL-')) for (const end of relEnds.get(t) ?? [t]) face.add(end)
      else face.add(t)
    }
    return face
  }
  const ruleFaceById = new Map<string, Set<string>>()
  for (const r of [...pkg.scoreRules, ...pkg.exclusionRules]) ruleFaceById.set(r.id, ruleFace(r))
  const visible = new Set<string>()
  if (allow.size === 0) return visible
  const faceVisible = (face: Set<string>): boolean => face.size === 0 || [...face].every((t) => allow.has(t))
  for (const o of pkg.objects) if (allow.has(o.id)) visible.add(o.id)
  for (const r of [...pkg.scoreRules, ...pkg.exclusionRules]) {
    if (faceVisible(ruleFaceById.get(r.id) ?? new Set())) visible.add(r.id)
  }
  for (const tpl of pkg.skillTemplates) {
    // weights 键 → 打分规则传递闭包（同 ID 同权重的对照面）；外部/悬空规则键不可判类型面
    // → 以自身 id 入面（fail-closed：不可判不放行，不得回退空面冒充全局模板）
    const face = new Set<string>()
    for (const ruleId of Object.keys(tpl.weights ?? {})) {
      const rf = ruleFaceById.get(ruleId)
      if (rf === undefined) face.add(ruleId)
      else for (const t of rf) face.add(t)
    }
    if (faceVisible(face)) visible.add(tpl.id)
  }
  return visible
}

/** 条件/表达式标识符 → featureSources 键（P0-1 方案A 静态面）。`tag` 是成员判断保留字。 */
function warnCondFeatures(
  ruleId: string,
  expr: string,
  featureSources: Record<string, string> | undefined,
  warn: (code: string, where: string, message: string) => void,
  face: 'condition' | 'expression',
): void {
  let idents: string[]
  try {
    idents = referencedFeatures(expr).filter((n) => n !== 'tag')
  } catch {
    return // 语法错误由表达式校验另行报
  }
  if (idents.length === 0) return
  const declared = new Set(Object.keys(featureSources ?? {}))
  const missing = idents.filter((n) => !declared.has(n))
  if (missing.length === 0) return
  warn(
    'COND_FEATURE_UNDECLARED',
    ruleId,
    `${face} 引用特征 [${missing.join(', ')}] 未在 featureSources 声明`
      + '——运行时只读候选 features/tags（不读对象 attrs），接入层须投影；请补 featureSources 或改用 tags',
  )
}

/** 校验可选项（conversational-modeling P3/I6）。 */
export interface ValidateOptions {
  /** 对话骨架：提供时启用 SKELETON_OUT_OF_SCOPE 门（骨架外 ID → error）。 */
  skeleton?: SkeletonRecord | null
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 约束下沉判定链（吸收 OMF v9 §4.1.1）
 * ═══════════════════════════════════════════════════════════════════════════ */

export type ConstraintPlacement = 'attribute-refRules' | 'object-invariant' | 'o2-rule'

/**
 * 规则下沉判定链（OMF v9 §4.1.1 逐级下沉口径）：
 * 只依赖本属性值（`value`/`anchorAttr` 占位）→ Attribute.refRules；
 * 只依赖同一对象内部属性 → 对象 invariants；跨对象/对象外标识符 → O2 规则层。
 * `identOwner`：标识符 → 所属对象 id（OBJ-*）；`anchorAttr`：约束挂载的属性名（refRules 场景）。
 */
export function suggestConstraintPlacement(
  expression: string,
  identOwner: Record<string, string>,
  opts?: { anchorAttr?: string },
): { placement: ConstraintPlacement; reason: string } {
  let idents: string[]
  try {
    idents = [...new Set(referencedFeatures(expression).filter((n) => n !== 'tag'))]
  } catch {
    return { placement: 'o2-rule', reason: '表达式不可解析——交由 O2 规则层显式建模' }
  }
  const real = idents.filter((n) => n !== 'value' && n !== opts?.anchorAttr)
  if (real.length === 0) {
    return { placement: 'attribute-refRules', reason: '只依赖本属性值（value/自身）' }
  }
  const owners = new Set<string>()
  for (const n of real) {
    const owner = identOwner[n]
    if (owner === undefined) return { placement: 'o2-rule', reason: `标识符 ${n} 不在任何对象内（特征/跨对象）` }
    owners.add(owner)
  }
  if (opts?.anchorAttr === undefined && real.length === 1) {
    return { placement: 'attribute-refRules', reason: '只依赖单属性——可下沉为该属性 refRules（value 占位）' }
  }
  if (owners.size === 1) return { placement: 'object-invariant', reason: '只依赖同一对象内部属性' }
  return { placement: 'o2-rule', reason: '跨对象依赖' }
}

/**
 * 行为可追溯门禁（吸收 OMF v9 §8.7-5 防孤儿 + §6.5/§8.5 审批路径覆盖）：
 * - ORPHAN_BEHAVIOR：行为未被任何场景承载（behaviorRefs 圈外且无动作场景绑定）；
 * - ACTION_UNREACHABLE：动作绑定场景但场景 behaviorRefs 不含它（动作面孤儿）；
 * - APPROVAL_NO_REVIEW_GATE：审批类动作绑定场景的 reviewGate 未开（审批路径无人审闸覆盖）。
 * validate 落 warn；scaffold 生成后自检同口径（共享本函数防口径漂移）。
 */
export function checkBehaviorTraceability(pkg: OntologyPackage): Array<{ code: string; where: string; message: string }> {
  const out: Array<{ code: string; where: string; message: string }> = []
  const scenarioById = new Map(pkg.scenarios.map((s) => [s.id, s]))
  for (const b of pkg.behaviors) {
    const ac = b.actionContract
    const bound = ac !== undefined ? scenarioById.get(ac.scenarioBinding.scenarioId) : undefined
    const covered = pkg.scenarios.some(
      (s) =>
        s.behaviorRefs === undefined
        || s.behaviorRefs.includes(b.id)
        || (ac !== undefined && s.id === ac.scenarioBinding.scenarioId),
    )
    if (!covered) {
      out.push({
        code: 'ORPHAN_BEHAVIOR',
        where: b.id,
        message: `行为未被任何场景承载（behaviorRefs 圈外且无动作场景绑定）: ${b.id}——补接线或删除`,
      })
    }
    if (ac !== undefined && bound !== undefined && bound.behaviorRefs !== undefined && !bound.behaviorRefs.includes(b.id)) {
      out.push({
        code: 'ACTION_UNREACHABLE',
        where: b.id,
        message: `动作绑定场景 ${bound.id} 但该场景 behaviorRefs 不含本行为——动作面孤儿（运行面不可派发）`,
      })
    }
    const dk = ac?.scenarioBinding.decisionKind
    if ((dk === 'approval' || dk === 'both') && bound !== undefined && bound.reviewGate.required !== true) {
      out.push({
        code: 'APPROVAL_NO_REVIEW_GATE',
        where: b.id,
        message: `审批类动作绑定场景 ${bound.id} 的 reviewGate.required=false——审批路径无人审闸覆盖（通过/驳回须均经人审）`,
      })
    }
  }
  return out
}

/** 深度遍历任意值里的所有字符串。 */
function walkStrings(value: unknown, visit: (s: string) => void): void {
  if (typeof value === 'string') {
    visit(value)
    return
  }
  if (Array.isArray(value)) {
    for (const v of value) walkStrings(v, visit)
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value)) walkStrings(v, visit)
  }
}

/** 深度查找是否存在 `events` 建模键（§3.2：事件不是本体 Schema 要素）。 */
function findEventsKey(value: unknown, path: string, hits: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => findEventsKey(v, `${path}[${i}]`, hits))
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'events') hits.push(path === '' ? k : `${path}.${k}`)
      findEventsKey(v, path === '' ? k : `${path}.${k}`, hits)
    }
  }
}

/** 收集包内全部定义的 Schema ID；跨类/同类重复记入 dupes（§3.3：ID 全包唯一）。 */
function collectDefinedIds(pkg: OntologyPackage): {
  ids: Map<string, string>
  dupes: Array<{ id: string; first: string; second: string }>
  empty: string[]
} {
  const ids = new Map<string, string>()
  const dupes: Array<{ id: string; first: string; second: string }> = []
  const empty: string[] = []
  const add = (id: string, where: string): void => {
    if (!id) {
      empty.push(where)
      return
    }
    const first = ids.get(id)
    if (first === undefined) ids.set(id, where)
    else dupes.push({ id, first, second: where })
  }
  for (const o of pkg.objects) add(o.id, 'o1-objects/object-types.yaml')
  for (const r of pkg.relations) add(r.id, 'o1-objects/relation-types.yaml')
  for (const d of pkg.dictionaries) add(d.id, `o1-objects/dictionaries/${d.id}.yaml`)
  for (const b of pkg.behaviors) add(b.id, 'o2-behavior-rules/behavior-types.yaml')
  for (const b of pkg.o6Behaviors ?? []) add(b.id, `o6-behaviors/${b.id}.yaml`)
  for (const r of pkg.scoreRules) add(r.id, 'o2-behavior-rules/rules/score-rules.yaml')
  for (const r of pkg.exclusionRules) add(r.id, 'o2-behavior-rules/rules/exclusion-rules.yaml')
  for (const r of pkg.derateRules ?? []) add(r.id, 'o2-behavior-rules/rules/derate-rules.yaml')
  for (const s of pkg.skillTemplates) add(s.id, `o2-behavior-rules/skill-templates/${s.id}.yaml`)
  for (const s of pkg.scenarios) add(s.id, `o3-scenarios/${s.id}.yaml`)
  for (const p of pkg.analysisPlans ?? []) add(p.id, `o4-analysis-plans/${p.id}.yaml`)
  for (const q of pkg.queries ?? []) add(q.id, `o5-queries/${q.id}.yaml`)
  for (const f of pkg.fieldMaps) add(f.id, 'bindings/field-maps.yaml')
  for (const s of pkg.apiSources) add(s.id, 'bindings/api-sources.yaml')
  for (const m of pkg.sourceMaps ?? []) add(m.id, 'bindings/source-maps.yaml')
  return { ids, dupes, empty }
}

/**
 * 对一个包版本目录执行全部校验规则，返回问题清单（不落盘）。
 */
export function validatePackageDir(versionDir: string, opts?: ValidateOptions): {
  pkg: OntologyPackage
  errors: ValidationIssue[]
  warnings: ValidationIssue[]
  info: ValidationIssue[]
} {
  const pkg = loadPackage(versionDir)
  return { pkg, ...validatePackage(pkg, versionDir, opts) }
}

/** 对内存模型执行校验；versionDir 仅用于 events 扫描与 where 定位。 */
export function validatePackage(
  pkg: OntologyPackage,
  versionDir?: string,
  opts?: ValidateOptions,
): { errors: ValidationIssue[]; warnings: ValidationIssue[]; info: ValidationIssue[] } {
  const errors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []
  const info: ValidationIssue[] = []
  const external = new Set(pkg.meta.externalRefs ?? [])
  const { ids: defined, dupes, empty } = collectDefinedIds(pkg)

  const err = (code: string, where: string, message: string): void => {
    errors.push({ level: 'error', code, where, message })
  }
  const warn = (code: string, where: string, message: string): void => {
    warnings.push({ level: 'warn', code, where, message })
  }

  const resolved = (id: string): boolean => defined.has(id) || external.has(id)

  /* ── K 绑定（ontology-three-layer P2）：跨层解析 / 双算比对 / 冲突上墙 ── */

  let kFromIds = new Set<string>()
  if (pkg.meta.knowledgeRef !== undefined) {
    const attached = packageKnowledgeOf(pkg)
    const kres: KnowledgeResolution | null =
      attached?.resolution ?? (versionDir !== undefined ? resolveKnowledgeBinding(versionDir, pkg.meta) : null)
    const dual =
      attached?.dual ??
      (kres !== null && kres.ok
        ? buildKnowledgeDualReport(
            { objects: pkg.objects, relations: pkg.relations, dictionaries: pkg.dictionaries },
            kres.snapshot,
          )
        : null)
    if (kres === null) {
      err('KNOWLEDGE_REF_UNRESOLVED', 'package.yaml knowledgeRef', '包声明了 knowledgeRef，但无版本目录上下文无法解析')
    } else if (!kres.ok) {
      err(kres.code, 'package.yaml knowledgeRef', `K 绑定解析失败：${kres.reason}（双解析已回退包内 O1）`)
    } else if (dual !== null) {
      kFromIds = knowledgeFromIds(dual)
      const localCount =
        dual.local.objects.length + dual.local.relations.length + dual.local.dictionaries.length
      const fromKCount =
        dual.fromKnowledge.objects.length +
        dual.fromKnowledge.relations.length +
        dual.fromKnowledge.dictionaries.length
      info.push({
        level: 'info',
        code: 'KNOWLEDGE_REF',
        where: 'package.yaml',
        message:
          `知识绑定 ${kres.binding.version} → ${kres.binding.kver}（${kres.binding.namespace}，digest ${kres.binding.contentDigest.slice(0, 12)}…，`
          + `状态 ${kres.binding.status ?? '未知'}）；`
          + `双解析（先包内后 K）：包内 ${localCount} / K 补齐 ${fromKCount} / 一致 ${dual.identical.length} / 冲突 ${dual.conflicts.length}`
          + (dual.linked !== undefined && dual.linked.length > 0 ? ` / 链接 ${dual.linked.length}` : ''),
      })
      // K 签发态上墙（三层本体收口）：未签发 K 可开发/校验/派生，但签发本包前必须先签 K——
      // 与 store.ts transition 的 KNOWLEDGE_REF_UNISSUED 硬门同口径（此处 warn 不阻断迁移期）。
      if (kres.binding.status !== 'ISSUED') {
        warn(
          'KNOWLEDGE_REF_UNISSUED',
          'package.yaml knowledgeRef',
          `绑定的 K 版本 ${kres.binding.kver} 尚未签发（${kres.binding.status ?? '未知'}）：`
            + '可校验/派生/运行，但签发本包前须先完成 K 签发（CLI k transition / 工作台知识本体治理面）',
        )
      }
      for (const c of dual.conflicts) {
        err(
          'KNOWLEDGE_DUAL_CONFLICT',
          c.id,
          `K 双解析冲突（${c.kind} ${c.id}）：包内定义与 K ${kres.binding.kver} 内容不一致`
            + `（package ${c.packageDigest.slice(0, 8)} ≠ knowledge ${c.knowledgeDigest.slice(0, 8)}）`
            + '——包内优先；请收敛到 K 或移除包内副本',
        )
      }
      // 元素级 knowledgeRef（批 5 指引 §一）：语法 KOBJ/R + 命中 K 快照
      const kIdSet = new Set([
        ...kres.snapshot.objects.map((o) => o.id),
        ...kres.snapshot.relations.map((r) => r.id),
      ])
      for (const o of pkg.objects) {
        if (o.knowledgeRef === undefined) continue
        if (parseIdType(o.knowledgeRef) !== 'KOBJ') {
          err('REF_UNCLOSED', `OBJ ${o.id}`, `knowledgeRef 须为 KOBJ-*: ${o.knowledgeRef}`)
        } else if (!kIdSet.has(o.knowledgeRef)) {
          err('REF_UNCLOSED', `OBJ ${o.id}`, `knowledgeRef 未命中 K 快照: ${o.knowledgeRef}`)
        }
      }
      for (const r of pkg.relations) {
        if (r.knowledgeRef === undefined) continue
        if (parseIdType(r.knowledgeRef) !== 'R') {
          err('REF_UNCLOSED', `REL ${r.id}`, `knowledgeRef 须为 R-*: ${r.knowledgeRef}`)
        } else if (!kIdSet.has(r.knowledgeRef)) {
          err('REF_UNCLOSED', `REL ${r.id}`, `knowledgeRef 未命中 K 快照: ${r.knowledgeRef}`)
        }
      }
      // 元素级 knowledgeRef 目标唯一（评审 P2-4）：local↔K 一对一配对——指引 §一「知识实体与知识关系
      // 对应 O1 领域聚合根与聚合间关联」是一一对应关系，且批 5 口径「链接即消费、防双对象」。
      // 包内两个本地元素指向同一 K 元素时配对只落一个（localByLink 后者覆盖前者），另一个静默落空。
      const linkFirst = new Map<string, string>()
      const checkDupLink = (where: string, el: { id: string; knowledgeRef?: string }): void => {
        const kref = el.knowledgeRef
        if (kref === undefined) return
        const first = linkFirst.get(kref)
        if (first === undefined) {
          linkFirst.set(kref, el.id)
          return
        }
        err(
          'KNOWLEDGE_REF_DUP_TARGET',
          where,
          `元素 knowledgeRef 目标重复（local↔K 一对一配对）: ${kref} 已由 ${first} 链接`,
        )
      }
      for (const o of pkg.objects) checkDupLink(`OBJ ${o.id}`, o)
      for (const r of pkg.relations) checkDupLink(`REL ${r.id}`, r)
    }
  }

  // 评审 P1：未绑定 K 的包不得挂元素级 knowledgeRef（此前未绑分支静默放行悬空链接）
  if (pkg.meta.knowledgeRef === undefined) {
    for (const o of pkg.objects) {
      if (o.knowledgeRef !== undefined) {
        err('REF_UNCLOSED', `OBJ ${o.id}`, `元素 knowledgeRef 需要 package.yaml knowledgeRef 绑定: ${o.knowledgeRef}`)
      }
    }
    for (const r of pkg.relations) {
      if (r.knowledgeRef !== undefined) {
        err('REF_UNCLOSED', `REL ${r.id}`, `元素 knowledgeRef 需要 package.yaml knowledgeRef 绑定: ${r.knowledgeRef}`)
      }
    }
  }

  /* ── externalRefs 兼容开关（P4 双写期）：绑定 K 后进入只读兼容 ─────────── */

  if (pkg.meta.knowledgeRef !== undefined && external.size > 0) {
    warn(
      'EXTERNAL_REFS_DEPRECATED',
      'package.yaml',
      `包已绑定 knowledgeRef（K 层），externalRefs（${external.size} 条）进入只读兼容期：`
        + '跨包共享知识应入 K（知识域 TAG 命名空间）；K 迁移完成后废弃（设计 §4/§9.6 双写期口径）',
    )
  }

  /* ── error: 骨架外 ID（conversational-modeling I6） ────────────────────── */

  const skeleton = opts?.skeleton
  if (skeleton) {
    const allowed = new Set(skeleton.ids)
    for (const id of defined.keys()) {
      if (!allowed.has(id)) err('SKELETON_OUT_OF_SCOPE', id, `ID 不在骨架内: ${id}`)
    }
  }

  /* ── error: ID 全包唯一（§3.3；score/exclusion 共用 RULE-* 也算重复） ── */

  for (const d of dupes) {
    err('DUP_ID', d.id, `ID 重复: ${d.id}（已定义于 ${d.first}）`)
  }
  for (const where of empty) {
    err('ID_EMPTY', where, 'ID 为空')
  }

  /* ── 元素级认证（吸收清单 P0-3）：认证人须人工；编辑即失效（CERT_STALE） ── */

  for (const el of [...pkg.objects, ...pkg.scoreRules, ...pkg.exclusionRules, ...pkg.skillTemplates]) {
    const cert = (el as { id: string; certification?: ElementCertification }).certification
    if (cert === undefined) continue
    const where = `certification ${el.id}`
    if (typeof cert.by !== 'string' || cert.by.trim() === '' || NON_HUMAN_CERTIFIER.test(cert.by.trim())) {
      err('CERT_BY_AGENT', where, '认证人缺失或非人工（agent/llm 不得认证——认定在人工）')
      continue
    }
    if (
      typeof cert.at !== 'string' || cert.at === ''
      || typeof cert.digest !== 'string' || cert.digest === ''
    ) {
      warn('CERT_INVALID', where, '认证记录不完整（by/at/digest 须齐全）')
      continue
    }
    if (certificationStatusOf(el as { certification?: ElementCertification }) === 'stale') {
      warn('CERT_STALE', where, '元素内容已修改，认证自动失效（视同草稿）——请重新认证')
    }
  }

  /* ── lineage 显式声明（P2 版本 diff 配对）：声明须为同型合法元素 ID 且非自指 ── */

  for (const el of [...pkg.objects, ...pkg.scoreRules, ...pkg.exclusionRules, ...pkg.skillTemplates]) {
    const lineageOf = (el as { id: string; lineageOf?: unknown }).lineageOf
    if (lineageOf === undefined) continue
    const where = `lineageOf ${el.id}`
    if (typeof lineageOf !== 'string' || lineageOf.trim() === '' || parseIdType(lineageOf.trim()) === null) {
      err('LINEAGE_INVALID', where, `lineageOf 须为合法元素 ID（对方版本来源元素，dict-* 不是元素 ID）: ${String(lineageOf)}`)
      continue
    }
    // 同型校验：版本 diff 按元素面分别配对（diffview.pairVersionElements），异型/字典 ID 永不
    // 命中——不得静默漏配，声明时即拒收（dict-* 已被 parseIdType 拒，此处兜跨面前缀漂移）。
    if (parseIdType(lineageOf.trim()) !== parseIdType(el.id)) {
      err('LINEAGE_INVALID', where, `lineageOf 须与元素同型（${el.id} 的对方版本来源元素）: ${String(lineageOf)}`)
      continue
    }
    if (lineageOf.trim() === el.id) {
      err('LINEAGE_INVALID', where, 'lineageOf 不得指向自身（同源声明指向对方版本的来源元素）')
    }
  }

  /* ── error: 引用闭合（§7.1） ─────────────────────────────────────────── */

  for (const r of pkg.relations) {
    if (!resolved(r.from)) err('REF_UNCLOSED', `REL ${r.id}`, `from 引用未闭合: ${r.from}`)
    if (!resolved(r.to)) err('REF_UNCLOSED', `REL ${r.id}`, `to 引用未闭合: ${r.to}`)
  }
  for (const b of pkg.behaviors) {
    if (!resolved(b.anchor)) err('REF_UNCLOSED', `BHV ${b.id}`, `anchor 引用未闭合: ${b.anchor}`)
    for (const rel of b.relations ?? []) {
      if (!resolved(rel)) err('REF_UNCLOSED', `BHV ${b.id}`, `relations 引用未闭合: ${rel}`)
    }
    /* M1-C 动作契约（方案 §6）：受限可校验表达，不嵌任意代码 */
    const ac = b.actionContract
    if (ac !== undefined) {
      const where = `BHV ${b.id} actionContract`
      if (!Array.isArray(ac.fields) || ac.fields.length === 0) {
        err('ACTION_CONTRACT_INVALID', where, 'fields 须为非空数组（载荷字段白名单）')
      } else {
        const seen = new Set<string>()
        for (const f of ac.fields) {
          if (typeof f.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(f.name)) {
            err('ACTION_CONTRACT_INVALID', where, `字段名非法: ${String(f.name)}`)
            continue
          }
          if (seen.has(f.name)) err('ACTION_CONTRACT_INVALID', where, `字段重复: ${f.name}`)
          seen.add(f.name)
          if (!['string', 'int', 'float', 'bool', 'date', 'ref'].includes(f.type)) {
            err('ACTION_CONTRACT_INVALID', where, `字段 ${f.name} 类型非法: ${String(f.type)}`)
          }
          // widget 建模声明（OMF §8.3）：仅 'textarea' 合法且仅 string 字段可用——误挂即拒，
          // 不得静默换控件吞掉 NUMBER/COMBO/POPUP_SELECT 语义
          if (f.widget !== undefined && (f.widget !== 'textarea' || f.type !== 'string')) {
            err('WIDGET_INVALID', where, `字段 ${f.name} widget 仅 'textarea' 且仅 string 字段可用（widget=${String(f.widget)}, type=${String(f.type)}）`)
          }
          if (typeof f.required !== 'boolean') {
            err('ACTION_CONTRACT_INVALID', where, `字段 ${f.name} required 须为布尔: ${String(f.required)}`)
          }
          if (f.type === 'ref') {
            if (!Array.isArray(f.refTypes) || f.refTypes.length === 0) {
              err('ACTION_CONTRACT_INVALID', where, `ref 字段 ${f.name} 须声明非空 refTypes（允许的对象类型）`)
            }
            for (const rt of f.refTypes ?? []) {
              if (!resolved(rt)) err('REF_UNCLOSED', where, `字段 ${f.name} refTypes 引用未闭合: ${rt}`)
            }
          }
          if (f.range !== undefined) {
            if (f.type !== 'int' && f.type !== 'float') {
              err('ACTION_CONTRACT_INVALID', where, `字段 ${f.name} 仅 int/float 可有 range`)
            }
            const { min, max } = f.range
            if ((min !== undefined && (typeof min !== 'number' || !Number.isFinite(min)))
              || (max !== undefined && (typeof max !== 'number' || !Number.isFinite(max)))) {
              err('ACTION_CONTRACT_INVALID', where, `字段 ${f.name} range 须为有限数值`)
            } else if (typeof min === 'number' && typeof max === 'number' && min > max) {
              err('ACTION_CONTRACT_INVALID', where, `字段 ${f.name} range min(${min}) > max(${max})`)
            }
          }
        }
      }
      for (const rel of ac.requires?.relations ?? []) {
        if (!resolved(rel)) err('REF_UNCLOSED', where, `requires.relations 引用未闭合: ${rel}`)
      }
      const badCond = (c: unknown): boolean => {
        if (typeof c !== 'object' || c === null) return true
        const r = c as { attr?: unknown; op?: unknown; value?: unknown }
        return (
          typeof r.attr !== 'string' || r.attr === ''
          || !['=', '!=', '>', '<', '>=', '<='].includes(r.op as string)
          || (typeof r.value !== 'string' && typeof r.value !== 'number')
        )
      }
      // 条件 attr 闭合（断链显式化）：裸 attr 名须在锚点对象属性表（含值对象字段）或
      // requires.relations 触达对象属性表上（前置可关涉关联对象状态）；锚点/关系为外部
      // 未知（externalRefs）时属性表不可知不判，包内悬空 attr（笔误）即拒。
      const anchorObj = pkg.objects.find((o) => o.id === b.anchor)
      const knownObjs: typeof pkg.objects = []
      if (anchorObj !== undefined) knownObjs.push(anchorObj)
      // 属性全集仅在「锚点与关联触达全在包内」时可知；外部/悬空引用出现即不可判不判
      let attrUniverseKnown = anchorObj !== undefined
      for (const rel of ac.requires?.relations ?? []) {
        const rr = pkg.relations.find((x) => x.id === rel)
        if (rr === undefined) {
          attrUniverseKnown = false
          continue
        }
        for (const end of [rr.from, rr.to]) {
          const o = pkg.objects.find((x) => x.id === end)
          if (o !== undefined) knownObjs.push(o)
          else attrUniverseKnown = false
        }
      }
      const condAttrs = new Set<string>()
      for (const o of knownObjs) {
        for (const a of o.attributes) condAttrs.add(a.name)
        for (const vo of o.valueObjects ?? []) for (const a of vo.attributes) condAttrs.add(a.name)
      }
      for (const c of [...(ac.requires?.states ?? []), ...(ac.precondition ?? [])]) {
        // 受限合取项：attr op 常量——不接受任意表达式/函数/嵌套结构
        if (badCond(c)) err('ACTION_CONTRACT_INVALID', where, `条件须为受限形式 attr op 常量: ${JSON.stringify(c)}`)
        else if (attrUniverseKnown && !condAttrs.has((c as { attr: string }).attr)) {
          err('REF_UNCLOSED', where, `条件 attr 不在锚点/关联对象属性表: ${(c as { attr: string }).attr}`)
        }
      }
      if (!Array.isArray(ac.requiredRoles) || ac.requiredRoles.length === 0) {
        err('ACTION_CONTRACT_INVALID', where, 'requiredRoles 须为非空数组（所需业务角色）')
      } else if (ac.requiredRoles.some((r) => typeof r !== 'string' || r === '')) {
        err('ACTION_CONTRACT_INVALID', where, 'requiredRoles 元素须为非空字符串')
      }
      if (
        typeof ac.connector?.capability !== 'string' || ac.connector.capability === ''
        || typeof ac.connector?.contractVersion !== 'string' || ac.connector.contractVersion === ''
      ) {
        err('ACTION_CONTRACT_INVALID', where, 'connector 须声明 capability 与 contractVersion')
      }
      const sb = ac.scenarioBinding
      if (typeof sb?.scenarioId !== 'string' || !pkg.scenarios.some((s) => s.id === sb.scenarioId)) {
        err('REF_UNCLOSED', where, `scenarioBinding.scenarioId 引用未闭合: ${String(sb?.scenarioId)}`)
      }
      if (!['business-review', 'approval', 'both'].includes(sb?.decisionKind as string)) {
        err('ACTION_CONTRACT_INVALID', where, `decisionKind 非法: ${String(sb?.decisionKind)}`)
      }
    }
  }
  for (const s of pkg.skillTemplates) {
    for (const ruleId of Object.keys(s.weights)) {
      if (!resolved(ruleId)) err('REF_UNCLOSED', `SKL ${s.id}`, `weights 引用未闭合: ${ruleId}`)
    }
  }
  // featureSources（v0.2.1）：规则 → O1 引用位；值须为 OBJ-*/REL-* 且闭合
  for (const r of [...pkg.scoreRules, ...pkg.exclusionRules]) {
    const fsmap = r.featureSources
    if (!fsmap) continue
    for (const [feat, target] of Object.entries(fsmap)) {
      if (typeof target !== 'string' || !/^(OBJ|REL)-[A-Z0-9-]+$/.test(target)) {
        err('REF_UNCLOSED', r.id, `featureSources.${feat} 须指向 OBJ-*/REL-*: ${String(target)}`)
      } else if (!resolved(target)) {
        err('REF_UNCLOSED', r.id, `featureSources.${feat} 引用未闭合: ${target}`)
      }
    }
  }

  /* ── error: 包级 featureRecipes（scenario-prep S2.2） ──────────────────── */
  if (pkg.featureRecipes !== undefined) {
    if (!Array.isArray(pkg.featureRecipes)) {
      err('FEATURE_RECIPE_INVALID', 'package.yaml', 'featureRecipes 须为数组')
    } else {
      // 宽松闭合：since.attr 须存在于任一声明了 featureSources 的规则目标对象上。
      const fsTargetObjs = new Set<string>()
      for (const r of [...pkg.scoreRules, ...pkg.exclusionRules]) {
        for (const target of Object.values(r.featureSources ?? {})) {
          if (typeof target === 'string' && target.startsWith('OBJ-')) fsTargetObjs.add(target)
        }
      }
      const objAttrNames = new Map<string, Set<string>>()
      for (const o of pkg.objects) {
        objAttrNames.set(o.id, new Set(o.attributes.map((a) => a.name)))
      }
      for (const [i, recipe] of pkg.featureRecipes.entries()) {
        const where = `featureRecipes[${i}]`
        if (typeof recipe?.name !== 'string' || recipe.name === '') {
          err('FEATURE_RECIPE_INVALID', where, 'name 须为非空字符串')
          continue
        }
        if (recipe.now !== undefined && recipe.now !== null) {
          err('FEATURE_RECIPE_INVALID', where, `${recipe.name}: 包级配方禁写 now（运行时由执行层注入，写死破坏回放确定性）`)
        }
        const kind = recipe.kind
        if (kind !== 'since' && kind !== 'count' && kind !== 'sum' && kind !== 'ratio') {
          err('FEATURE_RECIPE_INVALID', where, `${recipe.name}: kind 须为 since | count | sum | ratio`)
          continue
        }
        if (kind === 'since') {
          if (typeof recipe.attr !== 'string' || recipe.attr === '') {
            err('FEATURE_RECIPE_INVALID', where, `${recipe.name}: since 须有 attr`)
          } else if (fsTargetObjs.size > 0) {
            const onAny = [...fsTargetObjs].some((oid) => objAttrNames.get(oid)?.has(recipe.attr as string))
            if (!onAny) {
              err(
                'FEATURE_RECIPE_INVALID',
                where,
                `${recipe.name}: attr ${recipe.attr} 不存在于任一 featureSources 目标对象（宽松闭合失败）`,
              )
            }
          }
        } else if (kind === 'count' || kind === 'sum') {
          if (recipe.source !== 'behaviors') {
            err(
              'FEATURE_RECIPE_INVALID',
              where,
              `${recipe.name}: ${kind} 须有 source = behaviors（统计挂行为事件；relation 是稳定结构，不作流水账统计）`,
            )
          }
          // filter.type → 行为类型闭合（断链显式化）：悬空/笔误 filter.type 会让 count/sum
          // 恒不匹配、静默产出 0 且标 declared:true 伪装成算出值——起草/校验即拒
          const filterType = (recipe as { filter?: { type?: unknown } }).filter?.type
          if (
            filterType !== undefined
            && (typeof filterType !== 'string'
              || (!pkg.behaviors.some((bhv) => bhv.id === filterType)
                // 评审 P2-6 同型缺口：O6 行为也是合法行为类型（o6-behaviors/），同入闭包集合
                && !(pkg.o6Behaviors ?? []).some((bhv) => bhv.id === filterType)
                && !external.has(filterType)))
          ) {
            err('FEATURE_RECIPE_INVALID', where, `${recipe.name}: filter.type 引用未闭合（行为类型不存在）: ${String(filterType)}`)
          }
          if (kind === 'sum') {
            if (typeof recipe.attr !== 'string' || recipe.attr === '') {
              err('FEATURE_RECIPE_INVALID', where, `${recipe.name}: sum 须有 attr`)
            }
            if (
              recipe.windowHours !== undefined
              && (typeof recipe.windowHours !== 'number' || !Number.isFinite(recipe.windowHours) || recipe.windowHours <= 0)
            ) {
              err('FEATURE_RECIPE_INVALID', where, `${recipe.name}: windowHours 须为正数`)
            }
            if (recipe.timeField !== undefined && (typeof recipe.timeField !== 'string' || recipe.timeField === '')) {
              err('FEATURE_RECIPE_INVALID', where, `${recipe.name}: timeField 须为非空字符串`)
            }
            if (recipe.timeField !== undefined && recipe.windowHours === undefined) {
              err('FEATURE_RECIPE_INVALID', where, `${recipe.name}: timeField 仅在带窗（windowHours）时生效——请给出 windowHours 或移除 timeField`)
            }
          }
        } else {
          if (typeof recipe.num !== 'string' || recipe.num === '' || typeof recipe.den !== 'string' || recipe.den === '') {
            err('FEATURE_RECIPE_INVALID', where, `${recipe.name}: ratio 须有 num 与 den`)
          }
          // num/den 未出现在 featureSources 也允许（中间派生键，如 half = n/n）
        }
      }
    }
  }
  // P0-1 方案A：排除/打分条件只读候选 features 与 tags（不读对象 attrs）。
  // 条件里的特征名须在 featureSources 声明（接入层投影契约的静态面）；
  // 打分表达式 featureSources 整体缺省时视为未启用图谱挂接、不强制（兼容 AML 等旧包）。
  for (const r of pkg.exclusionRules) {
    warnCondFeatures(r.id, r.condition, r.featureSources, warn, 'condition')
  }
  for (const r of pkg.scoreRules) {
    if (r.featureSources) warnCondFeatures(r.id, r.expression, r.featureSources, warn, 'expression')
  }
  /* O5 查询集（前置声明：O4 QUERY 步与场景 queryRefs 闭合共用） */
  const queries = pkg.queries ?? []
  const queryIds = new Set(queries.map((q) => q.id))

  /* ── O4 分析计划（类型判定指引 o4-analysis-plans/） ───────────────────── */
  const plans = pkg.analysisPlans ?? []
  const planSceneSeen = new Map<string, string>()
  const O4_STEP_TYPES = new Set([
    'DATA_INGEST',
    'QUERY',
    'BEHAVIOR_CALL',
    'RULE_EVALUATE',
    'SKILL_RUN',
    'AUDIT_CHECK',
    'HUMAN_REVIEW',
  ])
  for (const plan of plans) {
    const where = `PLAN ${String(plan.id ?? '')}`
    if (typeof plan.id !== 'string' || parseIdType(plan.id) !== 'PLAN') {
      err('ID_INVALID', where, `计划 id 须为 PLAN-<TAG>-<NAME>: ${String(plan.id)}`)
    }
    if (typeof plan.name !== 'string' || plan.name.trim() === '') {
      err('PLAN_INVALID', where, 'name 须为非空字符串')
    }
    if (typeof plan.sceneRef !== 'string' || !pkg.scenarios.some((s) => s.id === plan.sceneRef)) {
      err('REF_UNCLOSED', where, `sceneRef 引用未闭合（须指向包内 O3 场景入口）: ${String(plan.sceneRef)}`)
    } else {
      const prev = planSceneSeen.get(plan.sceneRef)
      if (prev !== undefined) {
        err('PLAN_INVALID', where, `sceneRef ${plan.sceneRef} 被 ${prev} 与 ${plan.id} 重复绑定（一场景至多一计划）`)
      } else {
        planSceneSeen.set(plan.sceneRef, plan.id)
      }
    }
    if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
      err('PLAN_INVALID', where, 'steps 须为非空数组')
      continue
    }
    if (plan.steps.length > 20) {
      err('PLAN_INVALID', where, `步骤数 ${plan.steps.length} 超过上限 20`)
    }
    const stepIds = new Set<string>()
    for (const st of plan.steps) {
      if (typeof st?.stepId !== 'string' || st.stepId === '') {
        err('PLAN_INVALID', where, 'step.stepId 须为非空字符串')
        continue
      }
      if (stepIds.has(st.stepId)) err('PLAN_INVALID', where, `stepId 重复: ${st.stepId}`)
      stepIds.add(st.stepId)
      if (!O4_STEP_TYPES.has(st.stepType)) {
        err('PLAN_INVALID', where, `stepType 非法: ${String(st.stepType)}（${st.stepId}）`)
      }
      if (st.stepType === 'QUERY' || (st.queryRefs !== undefined && st.queryRefs.length > 0)) {
        if (st.stepType === 'QUERY' && (!Array.isArray(st.queryRefs) || st.queryRefs.length === 0)) {
          err('PLAN_INVALID', where, `QUERY 步须声明非空 queryRefs（${st.stepId}）`)
        }
        for (const qid of st.queryRefs ?? []) {
          if (!queryIds.has(qid)) err('REF_UNCLOSED', where, `QUERY 步 queryRefs 引用未闭合: ${String(qid)}`)
        }
      }
      // 步骤调用的行为/规则引用闭合（指引 §五「步骤调用 O5 查询、O6 行为与 O2 规则」，评审 P2 补齐）
      for (const bref of st.behaviorRefs ?? []) {
        if (!pkg.behaviors.some((b) => b.id === bref) && !(pkg.o6Behaviors ?? []).some((b) => b.id === bref)) {
          err('REF_UNCLOSED', where, `步骤 behaviorRefs 引用未闭合: ${String(bref)}`)
        }
      }
      for (const rref of st.ruleRefs ?? []) {
        if (
          !pkg.scoreRules.some((r) => r.id === rref)
          && !pkg.exclusionRules.some((r) => r.id === rref)
          && !(pkg.derateRules ?? []).some((r) => r.id === rref)
        ) {
          err('REF_UNCLOSED', where, `步骤 ruleRefs 引用未闭合: ${String(rref)}`)
        }
      }
    }
    // dependsOn 闭合 + 无环（Kahn 拓扑）
    const indeg = new Map<string, number>([...stepIds].map((id) => [id, 0]))
    const outs = new Map<string, string[]>([...stepIds].map((id) => [id, []]))
    for (const st of plan.steps) {
      if (typeof st?.stepId !== 'string' || !stepIds.has(st.stepId)) continue
      for (const dep of st.dependsOn ?? []) {
        if (!stepIds.has(dep)) {
          err('REF_UNCLOSED', where, `dependsOn 引用未闭合: ${st.stepId} → ${String(dep)}`)
          continue
        }
        outs.get(dep)?.push(st.stepId)
        indeg.set(st.stepId, (indeg.get(st.stepId) ?? 0) + 1)
      }
    }
    const queue = [...stepIds].filter((id) => (indeg.get(id) ?? 0) === 0)
    let seen = 0
    while (queue.length > 0) {
      const id = queue.pop() as string
      seen += 1
      for (const next of outs.get(id) ?? []) {
        const d = (indeg.get(next) ?? 0) - 1
        indeg.set(next, d)
        if (d === 0) queue.push(next)
      }
    }
    if (seen < stepIds.size) err('PLAN_INVALID', where, 'dependsOn 存在环（步骤依赖须为 DAG）')
  }

  /* ── O5 查询与报表（类型判定指引 o5-queries/） ────────────────────────── */
  const O5_JOIN_TYPES = new Set(['ONE_TO_ONE', 'ONE_TO_MANY', 'MANY_TO_ONE', 'MANY_TO_MANY'])
  const isObjectRef = (id: unknown): boolean => typeof id === 'string' && pkg.objects.some((o) => o.id === id)
  for (const q of queries) {
    const where = `QUERY ${String(q.id ?? '')}`
    if (typeof q.id !== 'string' || parseIdType(q.id) !== 'QUERY') {
      err('ID_INVALID', where, `查询 id 须为 QUERY-<TAG>-<NAME>: ${String(q.id)}`)
    }
    if (typeof q.name !== 'string' || q.name.trim() === '') {
      err('QUERY_INVALID', where, 'name 须为非空字符串')
    }
    if (!Array.isArray(q.sourceObjects) || q.sourceObjects.length === 0) {
      err('QUERY_INVALID', where, 'sourceObjects 须为非空数组')
    } else {
      for (const s of q.sourceObjects) {
        if (!isObjectRef(s)) err('REF_UNCLOSED', where, `sourceObjects 引用未闭合: ${String(s)}`)
      }
    }
    let multiSource = false
    for (const j of q.joins ?? []) {
      if (!isObjectRef(j?.objectId)) err('REF_UNCLOSED', where, `joins.objectId 引用未闭合: ${String(j?.objectId)}`)
      if (!O5_JOIN_TYPES.has(j?.type)) err('QUERY_INVALID', where, `joins.type 非法（受支持集合）: ${String(j?.type)}`)
      if (typeof j?.on !== 'string' || j.on.trim() === '') err('QUERY_INVALID', where, 'joins.on 须为非空关联条件')
      if (j?.type === 'ONE_TO_MANY' || j?.type === 'MANY_TO_MANY') multiSource = true
    }
    for (const p of q.parameters ?? []) {
      if (typeof p?.name !== 'string' || p.name === '' || typeof p.type !== 'string' || p.type === '') {
        err('QUERY_INVALID', where, 'parameters 须为 {name,type} 非空')
      }
    }
    if (q.conditions !== undefined && (!Array.isArray(q.conditions) || q.conditions.some((c) => typeof c !== 'string'))) {
      err('QUERY_INVALID', where, 'conditions 须为字符串数组')
    }
    if (!Array.isArray(q.resultColumns) || q.resultColumns.length === 0) {
      err('QUERY_INVALID', where, 'resultColumns 须为非空数组')
    } else {
      for (const c of q.resultColumns) {
        if (!isObjectRef(c?.objectRef)) err('REF_UNCLOSED', where, `resultColumns.objectRef 引用未闭合: ${String(c?.objectRef)}`)
        if (typeof c?.attr !== 'string' || c.attr === '') err('QUERY_INVALID', where, 'resultColumns.attr 须为非空')
      }
    }
    if (q.aggregation !== undefined && q.aggregation !== 'none' && q.aggregation !== 'group-by' && q.aggregation !== 'count') {
      err('QUERY_INVALID', where, `aggregation 须为 none|group-by|count: ${String(q.aggregation)}`)
    }
    if (multiSource && q.aggregation === undefined) {
      err('QUERY_INVALID', where, '一对多来源（ONE_TO_MANY/MANY_TO_MANY）须显式声明 aggregation（none/group-by/count）')
    }
  }

  /* ── O2 DERATE 降权规则 + feature-scaling 处置阈值（类型判定指引批 4） ── */
  for (const r of pkg.derateRules ?? []) {
    const where = `RULE ${String(r.id ?? '')}`
    if (typeof r.id !== 'string' || parseIdType(r.id) !== 'RULE') {
      err('ID_INVALID', where, `规则 id 须为 RULE-<TAG>-<NAME>: ${String(r.id)}`)
    }
    if (typeof r.name !== 'string' || r.name.trim() === '') err('RULE_INVALID', where, 'name 须为非空字符串')
    if (typeof r.derateFactor !== 'number' || !Number.isFinite(r.derateFactor) || r.derateFactor <= 0 || r.derateFactor > 1) {
      err('RULE_INVALID', where, `derateFactor 须为 0 < f ≤ 1: ${String(r.derateFactor)}`)
    }
    if (typeof r.condition !== 'string' || r.condition.trim() === '') {
      err('RULE_INVALID', where, 'condition 须为非空字符串')
    } else {
      // 评审 P1：与打分/排除同口径的表达式语法闸（坏语法运行时被吞成不匹配）
      const condErr = validateExpression(r.condition)
      if (condErr !== null) err('EXPR_INVALID', where, `降权条件语法错误: ${condErr}`)
    }
    warnCondFeatures(r.id, r.condition, r.featureSources, warn, 'condition')
  }
  const fs = pkg.featureScaling
  if (fs === undefined) {
    warn(
      'FEATURE_SCALING_MISSING',
      'o2-behavior-rules/feature-scaling.yaml',
      '缺 feature-scaling.yaml（指引要求声明 disposition.reviewThreshold/highRiskThreshold）——迁移波次补',
    )
  } else {
    const d = fs.disposition as { reviewThreshold?: unknown; highRiskThreshold?: unknown } | undefined
    const rt = d?.reviewThreshold
    const ht = d?.highRiskThreshold
    if (typeof rt !== 'number' || !Number.isFinite(rt) || typeof ht !== 'number' || !Number.isFinite(ht)) {
      err('FEATURE_SCALING_INVALID', 'o2-behavior-rules/feature-scaling.yaml', 'disposition.reviewThreshold/highRiskThreshold 须为数值')
    } else if (!(0 <= rt && rt < ht && ht <= 1)) {
      err(
        'FEATURE_SCALING_INVALID',
        'o2-behavior-rules/feature-scaling.yaml',
        `须满足 0 ≤ reviewThreshold < highRiskThreshold ≤ 1（现 ${rt} / ${ht}）`,
      )
    }
  }

  /* ── O6 行为模型（类型判定指引 o6-behaviors/） ────────────────────────── */
  const o6List = pkg.o6Behaviors ?? []
  const o6ById = new Map(o6List.map((b) => [b.id, b]))
  const o6Ids = new Set(o6ById.keys())
  for (const b of o6List) {
    const where = `BEHAVIOR ${String(b.id ?? '')}`
    if (typeof b.id !== 'string' || parseIdType(b.id) !== 'BEHAVIOR') {
      err('ID_INVALID', where, `行为 id 须为 BEHAVIOR-<TAG>-<NAME>: ${String(b.id)}`)
    }
    if (typeof b.name !== 'string' || b.name.trim() === '') {
      err('BEHAVIOR_INVALID', where, 'name 须为非空字符串（动宾短语）')
    }
    if (b.capability !== 'READ' && b.capability !== 'WRITE') {
      err('BEHAVIOR_INVALID', where, `capability 须为 READ|WRITE: ${String(b.capability)}`)
    }
    for (const end of ['ownerEntity', 'objectEntity'] as const) {
      const v = b[end]
      if (typeof v !== 'string' || !pkg.objects.some((o) => o.id === v)) {
        err('REF_UNCLOSED', where, `${end} 引用未闭合（须指向 O1 对象）: ${String(v)}`)
      }
    }
    if (!Array.isArray(b.inputObjectTypes) || b.inputObjectTypes.length === 0) {
      err('BEHAVIOR_INVALID', where, 'inputObjectTypes 须为非空数组')
    } else {
      for (const t of b.inputObjectTypes) {
        if (typeof t !== 'string' || !pkg.objects.some((o) => o.id === t)) {
          err('REF_UNCLOSED', where, `inputObjectTypes 引用未闭合: ${String(t)}`)
        }
      }
    }
    if (b.failureSemantics !== 'ABORT' && b.failureSemantics !== 'COMPENSATE' && b.failureSemantics !== 'MANUAL') {
      err('BEHAVIOR_INVALID', where, `failureSemantics 须为 ABORT|COMPENSATE|MANUAL: ${String(b.failureSemantics)}`)
    }
    if (b.failureSemantics === 'COMPENSATE') {
      const cb = b.compensateBehaviorRef
      if (typeof cb !== 'string' || cb === '') {
        err('BEHAVIOR_INVALID', where, 'failureSemantics=COMPENSATE 时必须声明 compensateBehaviorRef')
      } else if (!o6Ids.has(cb)) {
        err('REF_UNCLOSED', where, `compensateBehaviorRef 引用未闭合: ${cb}`)
      }
    }
    if (b.ruleRef !== undefined
      && !pkg.scoreRules.some((r) => r.id === b.ruleRef)
      && !pkg.exclusionRules.some((r) => r.id === b.ruleRef)
      && !(pkg.derateRules ?? []).some((r) => r.id === b.ruleRef)) {
      err('REF_UNCLOSED', where, `ruleRef 引用未闭合（须指向 O2 规则）: ${String(b.ruleRef)}`)
    }
    for (const t of b.syncTriggers ?? []) {
      const down = typeof t?.behaviorRef === 'string' ? o6ById.get(t.behaviorRef) : undefined
      if (!down) {
        err('REF_UNCLOSED', where, `syncTriggers.behaviorRef 引用未闭合: ${String(t?.behaviorRef)}`)
        continue
      }
      if (down.objectEntity === b.objectEntity) {
        err('BEHAVIOR_INVALID', where, `syncTriggers 下游 ${down.id} 须作用于其他对象（联动跨对象约束）`)
      }
      if (t.ruleRef !== undefined
        && !pkg.scoreRules.some((r) => r.id === t.ruleRef)
        && !pkg.exclusionRules.some((r) => r.id === t.ruleRef)
        && !(pkg.derateRules ?? []).some((r) => r.id === t.ruleRef)) {
        err('REF_UNCLOSED', where, `syncTriggers.ruleRef 引用未闭合: ${String(t.ruleRef)}`)
      }
    }
    if (b.knowledgeBehaviorRef !== undefined && (typeof b.knowledgeBehaviorRef !== 'string' || b.knowledgeBehaviorRef === '')) {
      err('BEHAVIOR_INVALID', where, 'knowledgeBehaviorRef 须为非空字符串')
    }
    // 评审 P2：与旧行为标签口径一致——场景未声明 behaviorRefs（缺省=全部）即承载，不算孤儿
    if (!pkg.scenarios.some((s) => s.behaviorRefs === undefined || s.behaviorRefs.includes(b.id))) {
      warn('ORPHAN_BEHAVIOR', where, `O6 行为未被任何场景 behaviorRefs 承载: ${b.id}——补接线或删除`)
    }
  }
  // 补偿行为禁止出现在任何 syncTriggers 联动链上（指引 §五）
  const syncTargets = new Set(
    o6List
      .flatMap((b) => (b.syncTriggers ?? []).map((t) => t?.behaviorRef))
      .filter((x): x is string => typeof x === 'string'),
  )
  const compensateTargets = new Set(o6List.map((b) => b.compensateBehaviorRef).filter((x): x is string => typeof x === 'string' && x !== ''))
  for (const id of syncTargets) {
    if (compensateTargets.has(id)) {
      err('BEHAVIOR_INVALID', `BEHAVIOR ${id}`, `补偿行为 ${id} 禁止出现在任何 syncTriggers 联动链上`)
    }
  }
  // 链头位置同样禁止（评审 P2-1）：指引 §五「补偿行为禁止出现在任何 syncTriggers 链上」是字面全位禁令——
  // 补偿行为自身声明 syncTriggers 即成为某条链的链头（虽不被别人指向，仍在链上），与被指向位同码拒。
  for (const b of o6List) {
    if (compensateTargets.has(String(b.id)) && (b.syncTriggers ?? []).length > 0) {
      err(
        'BEHAVIOR_INVALID',
        `BEHAVIOR ${b.id}`,
        `补偿行为 ${b.id} 禁止作为 syncTriggers 链头发起联动（禁止出现在任何 syncTriggers 联动链上）`,
      )
    }
  }

  for (const sc of pkg.scenarios) {
    for (const step of sc.pipeline) {
      for (const skillId of step.skillRefs ?? []) {
        if (!resolved(skillId)) err('REF_UNCLOSED', `SCN ${sc.id}`, `skillRefs 引用未闭合: ${skillId}`)
      }
    }
    // O4/O5/平台角色引用位（类型判定指引）：flowRefs 须命中计划且 sceneRef 与本卡一致
    if (sc.flowRefs !== undefined) {
      if (sc.flowRefs.length === 0) {
        err('REF_UNCLOSED', `SCN ${sc.id}`, 'flowRefs 显式空数组非法（无计划请省略键）')
      }
      for (const fid of sc.flowRefs) {
        const plan = plans.find((p) => p.id === fid)
        if (!plan) {
          err('REF_UNCLOSED', `SCN ${sc.id}`, `flowRefs 引用未闭合: ${fid}`)
        } else if (plan.sceneRef !== sc.id) {
          err('REF_UNCLOSED', `SCN ${sc.id}`, `flowRefs 指向的计划 ${fid} 的 sceneRef=${String(plan.sceneRef)} 与本卡不一致`)
        }
      }
    }
    if (sc.queryRefs !== undefined) {
      if (sc.queryRefs.length === 0) {
        err('REF_UNCLOSED', `SCN ${sc.id}`, 'queryRefs 显式空数组非法（无查询请省略键）')
      }
      for (const qid of sc.queryRefs) {
        if (!queryIds.has(qid)) err('REF_UNCLOSED', `SCN ${sc.id}`, `queryRefs 引用未闭合: ${qid}`)
      }
    }
    if (sc.roleRefs !== undefined && sc.roleRefs.some((r) => typeof r !== 'string' || r.trim() === '')) {
      err('SCN_INVALID', `SCN ${sc.id}`, 'roleRefs 须为非空平台角色编码数组')
    }
    // behaviorRefs/exclusionRefs（v1.1 引用位）：缺省 = 全部；显式数组须指向同类型元素
    for (const bhvId of sc.behaviorRefs ?? []) {
      if (!pkg.behaviors.some((b) => b.id === bhvId) && !(pkg.o6Behaviors ?? []).some((b) => b.id === bhvId)) {
        err('REF_UNCLOSED', `SCN ${sc.id}`, `behaviorRefs 引用未闭合: ${bhvId}`)
      }
    }
    for (const ruleId of sc.exclusionRefs ?? []) {
      if (!pkg.exclusionRules.some((r) => r.id === ruleId)) {
        err('REF_UNCLOSED', `SCN ${sc.id}`, `exclusionRefs 引用未闭合: ${ruleId}`)
      }
    }
    // P0-2：包内有排除规则但场景未声明 exclusionRefs（缺省=全部）→ 归属不固定、
    // 静态 ID_UNREFERENCED 与运行「全量应用」互相矛盾。签发门禁另升 error（ISSUE_GATE_EXCL_REFS）。
    if (pkg.exclusionRules.length > 0 && sc.exclusionRefs === undefined) {
      warn(
        'EXCL_REFS_MISSING',
        `SCN ${sc.id}`,
        `包内有 ${pkg.exclusionRules.length} 条排除规则，场景未声明 exclusionRefs（缺省=全部，归属不固定）——请显式列出`,
      )
    }
    // scoreRefs（D13 多场景协作）：缺省 = 全部；显式数组须非空且指向打分规则。
    // 空数组在运行侧 truthy 会收窄到 0 条规则（riskScore 恒 0、闸永不触发）——起草/校验即拒。
    if (sc.scoreRefs && sc.scoreRefs.length === 0) {
      err('REF_UNCLOSED', `SCN ${sc.id}`, 'scoreRefs 显式空数组非法（缺省=全部请省略键；限定范围请至少列 1 条打分规则）')
    }
    for (const ruleId of sc.scoreRefs ?? []) {
      if (!pkg.scoreRules.some((r) => r.id === ruleId)) {
        err('REF_UNCLOSED', `SCN ${sc.id}`, `scoreRefs 引用未闭合: ${ruleId}`)
      }
    }
    // scenario-prep S2.1：prep 结构白名单（hops 0..3、direction、features 布尔）
    if (sc.prep !== undefined) {
      const prep = sc.prep
      if (prep.expand !== undefined) {
        const e = prep.expand
        if (e.hops !== undefined) {
          if (typeof e.hops !== 'number' || !Number.isInteger(e.hops) || e.hops < 0 || e.hops > 3) {
            err('PREP_INVALID', `SCN ${sc.id}`, 'prep.expand.hops 须为 0..3 的整数')
          }
        }
        if (e.direction !== undefined && e.direction !== 'out' && e.direction !== 'in' && e.direction !== 'both') {
          err('PREP_INVALID', `SCN ${sc.id}`, 'prep.expand.direction 须为 out | in | both')
        }
        if (e.relationTypes !== undefined) {
          if (!Array.isArray(e.relationTypes) || e.relationTypes.some((t) => typeof t !== 'string' || t === '')) {
            err('PREP_INVALID', `SCN ${sc.id}`, 'prep.expand.relationTypes 须为非空字符串数组')
          } else {
            // relationTypes → REL-* 闭合（断链显式化）：悬空类型名会被 subgraph 静默过滤、
            // 邻域不扩展且 truncated=false 看似正常——校验即拒
            for (const t of e.relationTypes) {
              if (!/^REL-[A-Z0-9-]+$/.test(t) || !resolved(t)) {
                err('REF_UNCLOSED', `SCN ${sc.id}`, `prep.expand.relationTypes 引用未闭合: ${t}`)
              }
            }
          }
        }
      }
      if (prep.features !== undefined && typeof prep.features !== 'boolean') {
        err('PREP_INVALID', `SCN ${sc.id}`, 'prep.features 须为布尔')
      }
      if (prep.expand === undefined && prep.features === undefined) {
        err('PREP_INVALID', `SCN ${sc.id}`, 'prep 至少须声明 expand 或 features 之一')
      }
    }
    // 随包默认报表页契约（chat-run-report 图注布局侧）：surface 过 S2.2 同一校验——
    // 不合法签发前必须修（运行面另有回退默认模板的降级轴）
    if (sc.reportSurface !== undefined) {
      const check = validateReportSurface(sc.reportSurface)
      if (!check.ok) {
        for (const problem of check.errors) {
          err('REPORT_SURFACE_INVALID', `SCN ${sc.id}`, `reportSurface ${problem.where}: ${problem.message}`)
        }
      }
    }
    // D14：圈定打分后 riskScore 上限 = 圈内权重和（不二次归一，见 P3 拍板）——
    // 阈值超过上限则人审闸数学上不可达，签发前必须校准。
    if (sc.scoreRefs && sc.scoreRefs.length > 0) {
      const inScope = pkg.scoreRules.filter((r) => sc.scoreRefs!.includes(r.id))
      const sum = inScope.reduce((a, r) => a + r.weight, 0)
      if (sc.reviewGate.threshold > sum + 1e-9) {
        err(
          'REVIEW_GATE_UNREACHABLE',
          `SCN ${sc.id}`,
          `reviewGate.threshold ${sc.reviewGate.threshold} 超过 scoreRefs 圈内权重和 ${sum}`
          + '（riskScore 上限=圈内权重和；请下调阈值或扩大 scoreRefs）',
        )
      } else if (sc.reviewGate.threshold > sum * 0.9) {
        // C5 冒烟补充口径：刚够阈值也几乎不可达（仅近满分候选触发），提示标定过紧。
        warn(
          'REVIEW_GATE_TIGHT',
          `SCN ${sc.id}`,
          `reviewGate.threshold ${sc.reviewGate.threshold} 超过圈内权重和的 90%（和 ${sum}）`
          + '——仅近满分候选可触发，建议下调阈值',
        )
      }
    }
  }

  /* ── error: 属性可解析 + 字典可解析（属性表内） ───────────────────────── */

  const attrTables = new Map<string, Map<string, true>>()
  for (const o of pkg.objects) {
    const attrs = new Map<string, true>()
    for (const a of o.attributes) attrs.set(a.name, true)
    for (const vo of o.valueObjects ?? []) for (const a of vo.attributes) attrs.set(a.name, true)
    attrTables.set(o.id, attrs)
    const oAttrs = [...o.attributes, ...(o.valueObjects ?? []).flatMap((vo) => vo.attributes)]
    for (const a of oAttrs) {
      if (a.type === 'enum') {
        if (!a.enumValuesRef || !resolved(a.enumValuesRef)) {
          err('DICT_UNRESOLVED', `OBJ ${o.id}.${a.name}`, `enumValuesRef 不可解析: ${a.enumValuesRef ?? '(空)'}`)
        }
      }
      if (a.type === 'ref') {
        if (!a.refObject || !resolved(a.refObject)) {
          err('REF_UNCLOSED', `OBJ ${o.id}.${a.name}`, `refObject 引用未闭合: ${a.refObject ?? '(空)'}`)
        }
      }
      // widget 建模声明：仅 'textarea' 合法且仅 string 属性可用（误挂静默换控件即拒）
      if (a.widget !== undefined && (a.widget !== 'textarea' || a.type !== 'string')) {
        err('WIDGET_INVALID', `OBJ ${o.id}.${a.name}`, `widget 仅 'textarea' 且仅 string 属性可用（widget=${String(a.widget)}, type=${String(a.type)}）`)
      }
    }
  }
  for (const r of pkg.relations) {
    const attrs = new Map<string, true>()
    for (const a of r.attributes ?? []) attrs.set(a.name, true)
    attrTables.set(r.id, attrs)
    for (const a of r.attributes ?? []) {
      if (a.type === 'enum') {
        if (!a.enumValuesRef || !resolved(a.enumValuesRef)) {
          err('DICT_UNRESOLVED', `REL ${r.id}.${a.name}`, `enumValuesRef 不可解析: ${a.enumValuesRef ?? '(空)'}`)
        }
      }
      if (a.type === 'ref') {
        if (!a.refObject || !resolved(a.refObject)) {
          err('REF_UNCLOSED', `REL ${r.id}.${a.name}`, `refObject 引用未闭合: ${a.refObject ?? '(空)'}`)
        }
      }
      // widget 建模声明：仅 'textarea' 合法且仅 string 属性可用（误挂静默换控件即拒）
      if (a.widget !== undefined && (a.widget !== 'textarea' || a.type !== 'string')) {
        err('WIDGET_INVALID', `REL ${r.id}.${a.name}`, `widget 仅 'textarea' 且仅 string 属性可用（widget=${String(a.widget)}, type=${String(a.type)}）`)
      }
    }
  }

  /* ── 吸收 OMF v9：值对象/不变性/属性规则/字典纪律/下沉判定链/孤儿门禁 ── */

  // ⑤ 值对象 + 聚合不变性 + 属性级规则（expression 语法同 rules.ts，无 eval）
  for (const o of pkg.objects) {
    const attrNames = new Set<string>()
    for (const a of o.attributes) attrNames.add(a.name)
    const voNames = new Set<string>()
    for (const vo of o.valueObjects ?? []) {
      if (!vo.name) err('VO_INVALID', `OBJ ${o.id}`, '值对象 name 缺失')
      else if (attrNames.has(vo.name) || voNames.has(vo.name)) {
        err('VO_NAME_CONFLICT', `OBJ ${o.id}.${vo.name}`, '值对象名与属性名/其他值对象重名')
      }
      voNames.add(vo.name)
      const voAttrNames = new Set<string>()
      for (const a of vo.attributes) {
        if (voAttrNames.has(a.name) || attrNames.has(a.name)) {
          err('VO_ATTR_DUP', `OBJ ${o.id}.${vo.name}.${a.name}`, '值对象字段与对象属性/同组字段重名')
        }
        voAttrNames.add(a.name)
        attrNames.add(a.name)
      }
      if (vo.attributes.length === 0) err('VO_EMPTY', `OBJ ${o.id}.${vo.name}`, '值对象须至少一个字段')
      const eq = vo.equalityFields ?? []
      if (eq.length === 0) err('VO_EQUALITY_EMPTY', `OBJ ${o.id}.${vo.name}`, 'equalityFields 缺失（值相等判定字段必填）')
      for (const ef of eq) {
        if (!voAttrNames.has(ef)) {
          err('VO_EQUALITY_UNKNOWN', `OBJ ${o.id}.${vo.name}`, `equalityFields 引用未知字段: ${ef}`)
        }
      }
    }

    const identOwner: Record<string, string> = {}
    for (const n of attrNames) identOwner[n] = o.id

    for (const a of [...o.attributes, ...(o.valueObjects ?? []).flatMap((vo) => vo.attributes)]) {
      for (const rr of a.refRules ?? []) {
        const syntax = validateExpression(rr.expression)
        if (syntax !== null) {
          err('EXPR_INVALID', `OBJ ${o.id}.${a.name}`, `refRules 表达式语法错误: ${syntax}`)
          continue
        }
        let idents: string[] = []
        try {
          idents = [...new Set(referencedFeatures(rr.expression).filter((n) => n !== 'tag'))]
        } catch { continue }
        const unknown = idents.filter((n) => n !== 'value' && !attrNames.has(n))
        if (unknown.length > 0) {
          err('EXPR_UNRESOLVED', `OBJ ${o.id}.${a.name}`, `refRules 引用对象外标识符: ${unknown.join(', ')}`)
        }
        // ④ 下沉判定链：refRules 跨属性 → 上浮对象 invariants
        const hint = suggestConstraintPlacement(rr.expression, identOwner, { anchorAttr: a.name })
        if (hint.placement !== 'attribute-refRules') {
          info.push({
            level: 'info',
            code: 'CONSTRAINT_UPCAST',
            where: `OBJ ${o.id}.${a.name}`,
            message: `refRules 引用对象内其他属性——建议上浮为对象 invariants（${hint.reason}）`,
          })
        }
      }
    }
    for (const inv of o.invariants ?? []) {
      const syntax = validateExpression(inv.expression)
      if (syntax !== null) {
        err('EXPR_INVALID', `OBJ ${o.id}`, `invariants 表达式语法错误: ${syntax}`)
        continue
      }
      let idents: string[] = []
      try {
        idents = [...new Set(referencedFeatures(inv.expression).filter((n) => n !== 'tag'))]
      } catch { continue }
      const unknown = idents.filter((n) => !attrNames.has(n))
      if (unknown.length > 0) {
        err('EXPR_UNRESOLVED', `OBJ ${o.id}`, `invariants 引用对象外标识符: ${unknown.join(', ')}`)
      }
      // ④ 下沉判定链：invariants 只依赖单属性 → 下沉 Attribute.refRules
      const hint = suggestConstraintPlacement(inv.expression, identOwner)
      if (hint.placement === 'attribute-refRules') {
        info.push({
          level: 'info',
          code: 'CONSTRAINT_DOWNCAST',
          where: `OBJ ${o.id}`,
          message: `invariants 只依赖单属性——建议下沉为该属性 refRules（${hint.reason}）`,
        })
      }
    }
  }

  // ⑦ 数据字典纪律（§2.3.5）：已用项停用而非删除；code 稳定、label 可改
  for (const d of pkg.dictionaries) {
    const active = new Set<string>()
    for (const code of d.values ?? []) {
      if (active.has(code)) err('DICT_CODE_DUP', d.id, `字典项重复: ${code}`)
      active.add(code)
    }
    const retired = new Set<string>()
    for (const code of d.disabled ?? []) {
      if (retired.has(code)) err('DICT_CODE_DUP', d.id, `退役项重复: ${code}`)
      retired.add(code)
      if (active.has(code)) {
        err('DICT_ITEM_OVERLAP', d.id, `字典项 ${code} 同时在 values 与 disabled——退役项应移出 values、保留在 disabled`)
      }
    }
    for (const key of Object.keys(d.labels ?? {})) {
      if (!active.has(key) && !retired.has(key)) {
        err('DICT_LABEL_UNKNOWN', d.id, `labels 键不在 values/disabled 中: ${key}`)
      }
    }
  }

  // ③ 反向可追溯门禁（§8.7-5 防孤儿）+ ⑥ 审批路径覆盖（§6.5/§8.5）
  for (const t of checkBehaviorTraceability(pkg)) warn(t.code, t.where, t.message)

  /* ── error: 全包文本里的属性引用 `<OBJ|REL>.<attr>` 可解析 ───────────── */

  const seenAttrRef = new Set<string>()
  walkStrings(pkg, (s) => {
    for (const ref of extractAttrRefs(s)) {
      const key = `${ref.ownerId}.${ref.attrName}`
      if (seenAttrRef.has(key)) continue
      seenAttrRef.add(key)
      const owner = ref.ownerId
      if (!resolved(owner)) {
        err('ATTR_UNRESOLVED', 'package', `属性引用 owner 未闭合: ${key}`)
        continue
      }
      const attrs = attrTables.get(owner)
      if (attrs === undefined) {
        // owner 是外部声明的 ID：包内无属性表，视为已声明豁免。
        if (!external.has(owner)) err('ATTR_UNRESOLVED', 'package', `属性引用 owner 无属性表: ${key}`)
        continue
      }
      if (!attrs.has(ref.attrName)) {
        err('ATTR_UNRESOLVED', owner, `属性不可解析: ${key}`)
      }
    }
  })

  /* ── error: 源映射闭合（api-to-plugin S2.1）──────────────────────── */

  for (const smIssue of checkSourceMapsStatic(pkg)) {
    if (smIssue.level === 'error') err(smIssue.code, smIssue.where, smIssue.message)
    else warn(smIssue.code, smIssue.where, smIssue.message)
  }

  /* ── error: 权重合计 = 1.0 + 方法论模板权重集合一致（§7.1） ──────────── */

  const ruleWeights = new Map<string, number>()
  for (const r of pkg.scoreRules) ruleWeights.set(r.id, r.weight)
  if (pkg.scoreRules.length === 0) {
    warn('WEIGHT_EMPTY', 'o2-behavior-rules/rules/score-rules.yaml', '包内没有打分规则')
  } else {
    const sum = pkg.scoreRules.reduce((acc, r) => acc + (Number.isFinite(r.weight) ? r.weight : 0), 0)
    if (Math.abs(sum - 1.0) > WEIGHT_SUM_TOLERANCE) {
      err(
        'WEIGHT_SUM',
        'o2-behavior-rules/rules/score-rules.yaml',
        `打分规则权重合计 ${sum} ≠ 1.0`,
      )
    }
    for (const r of pkg.scoreRules) {
      if (!Number.isFinite(r.weight) || r.weight < 0) {
        err('WEIGHT_SUM', `RULE ${r.id}`, `权重非法: ${r.weight}`)
      }
      // 表达式语法在门禁拦截（round-13）：坏语法若漏到运行时，排除规则求值异常
      // 会被静默吞成「不匹配」（方向保守但不可见），打分规则则落待核实。
      const exprErr = validateExpression(r.expression)
      if (exprErr !== null) {
        err('EXPR_INVALID', `RULE ${r.id}`, `打分表达式语法错误: ${exprErr}`)
      }
    }
  }
  // 排除条件语法独立于权重分支检查（scoreRules 为空也必须过闸）。
  for (const r of pkg.exclusionRules) {
    const condErr = validateExpression(r.condition)
    if (condErr !== null) {
      err('EXPR_INVALID', `RULE ${r.id}`, `排除条件语法错误: ${condErr}`)
    }
  }
  for (const s of pkg.skillTemplates) {
    const keys = Object.keys(s.weights).sort()
    const ruleIds = [...ruleWeights.keys()].sort()
    const sameKeys = keys.length === ruleIds.length && keys.every((k, i) => k === ruleIds[i])
    if (!sameKeys) {
      err(
        'WEIGHT_SET_MISMATCH',
        `SKL ${s.id}`,
        `方法论模板权重集合与规则集合不一致（模板: ${keys.join(',') || '(空)'}；规则: ${ruleIds.join(',') || '(空)'}）`,
      )
      continue
    }
    for (const [ruleId, w] of Object.entries(s.weights)) {
      const expect = ruleWeights.get(ruleId)
      if (expect !== undefined && Math.abs(expect - w) > WEIGHT_SUM_TOLERANCE) {
        err('WEIGHT_SET_MISMATCH', `SKL ${s.id}`, `权重与规则 ${ruleId} 不一致: ${w} ≠ ${expect}`)
      }
    }
  }

  /* ── error: 事件不进 Schema（§3.2） ─────────────────────────────────── */

  if (versionDir && existsSync(versionDir)) {
    for (const rel of listSourceFiles(versionDir)) {
      if (rel === QUALITY_REPORT_FILE) continue
      let doc: unknown
      try {
        doc = loadYaml(readFileSync(join(versionDir, rel), 'utf8'))
      } catch {
        continue
      }
      const hits: string[] = []
      findEventsKey(doc, '', hits)
      for (const h of hits) {
        err('EVENTS_IN_SCHEMA', rel, `出现 events 建模元素: ${h}`)
      }
    }
  } else {
    const hits: string[] = []
    findEventsKey(pkg, '', hits)
    for (const h of hits) err('EVENTS_IN_SCHEMA', 'package', `出现 events 建模元素: ${h}`)
  }

  /* ── warn: ID 未被引用（AGT-/AUD-/TOOL- 豁免） ──────────────────────── */

  // 自身 `id` 字段不算引用；对象键（如 skillTemplate.weights 的键）计入引用。
  const referenced = new Set<string>()
  const markRefs = (value: unknown, underIdKey: boolean): void => {
    if (typeof value === 'string') {
      if (underIdKey) return
      for (const ref of extractAttrRefs(value)) referenced.add(ref.ownerId)
      for (const m of value.matchAll(/\b(?:[A-Z]+-[A-Z0-9]+(?:-[A-Z0-9]+)*|dict-[a-z0-9]+(?:-[a-z0-9]+)*)\b/g)) {
        referenced.add(m[0])
      }
      return
    }
    if (Array.isArray(value)) {
      for (const v of value) markRefs(v, false)
      return
    }
    if (value !== null && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        if (k !== 'id' && (/^[A-Z]+-[A-Z0-9-]+$/.test(k) || k.startsWith('dict-'))) referenced.add(k)
        markRefs(v, k === 'id')
      }
    }
  }
  markRefs(pkg, false)
  for (const id of defined.keys()) {
    if (kFromIds.has(id)) continue // K 共享要素不计入 B 包未引用（归属 K，不归本包）
    if (referenced.has(id)) continue
    if (UNREFERENCED_EXEMPT_PREFIXES.some((p) => id.startsWith(p))) continue
    warn('ID_UNREFERENCED', id, `ID 未被引用: ${id}`)
  }

  /* ── P1-5：模板语义风险 + 字典未引用（info/warn，不挡签发） ──────────── */

  for (const s of pkg.skillTemplates) {
    const texts = [s.outputTemplate ?? '', ...(s.steps ?? [])].filter(Boolean)
    for (const t of texts) {
      if (/(满溢|填充|占用).{0,12}\{riskScore\}|\{riskScore\}.{0,12}(满溢|填充|占用)/.test(t)) {
        info.push({
          level: 'info',
          code: 'TEMPLATE_SEMANTIC_RISK',
          where: `SKL ${s.id}`,
          message: `模板可能把 riskScore 读成填充率/满溢率：「${t.slice(0, 60)}」——请改用「综合风险分」措辞`,
        })
        break
      }
    }
  }

  {
    const dictUsed = new Set<string>()
    for (const o of pkg.objects) {
      for (const a of o.attributes) {
        if (a.enumValuesRef) dictUsed.add(a.enumValuesRef)
      }
    }
    for (const r of pkg.relations) {
      for (const a of r.attributes ?? []) {
        if (a.enumValuesRef) dictUsed.add(a.enumValuesRef)
      }
    }
    for (const d of pkg.dictionaries) {
      if (kFromIds.has(d.id)) continue
      if (!dictUsed.has(d.id)) {
        warn('DICT_UNREFERENCED', d.id, `字典未被任何属性 enumValuesRef 引用: ${d.id}——接线或删除`)
      }
    }
  }

  /* ── info: 覆盖统计（§7.1） ─────────────────────────────────────────── */

  info.push({
    level: 'info',
    code: 'COVERAGE',
    where: 'package',
    message:
      `对象 ${pkg.objects.length} / 关系 ${pkg.relations.length} / 字典 ${pkg.dictionaries.length} / ` +
      `行为 ${pkg.behaviors.length} / 打分规则 ${pkg.scoreRules.length} / 排除规则 ${pkg.exclusionRules.length} / ` +
      `方法论模板 ${pkg.skillTemplates.length} / 场景 ${pkg.scenarios.length} / ` +
      `字段映射 ${pkg.fieldMaps.length} / 数据源 ${pkg.apiSources.length} / 源映射 ${(pkg.sourceMaps ?? []).length}` +
      // 评审 P2-6：覆盖统计含 O6 行为（info 段追加，不动既有段序；消费面只读 code 不解析正文）
      ` / O6 行为 ${(pkg.o6Behaviors ?? []).length}`,
  })

  return { errors, warnings, info }
}

/**
 * 生成 quality-report.json 并落盘（校验器生成，不手改）。
 */
export function writeQualityReport(versionDir: string): QualityReport {
  const report = buildQualityReport(versionDir)
  writeFileSync(join(versionDir, QUALITY_REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  return report
}

/** 计算质量报告（不落盘）。 */
export function buildQualityReport(versionDir: string): QualityReport {
  const meta = readPackageMeta(versionDir)
  const { errors, warnings, info } = validatePackageDir(versionDir)
  const score = Math.max(0, Math.min(100, 100 - 10 * errors.length - 2 * warnings.length))
  return {
    package: meta.name,
    version: meta.version,
    generatedAt: new Date().toISOString(),
    errors,
    warnings,
    info,
    score,
    passed: errors.length === 0,
  }
}

/** 签发门禁结果（供端点回执）。 */
export interface IssueGateResult {
  score: number
  warnings: number
  scenarios: number
  scoreRules: number
  sources: number
  derived: number
}

/**
 * 签发门禁（签发端点在状态迁移前调用；core transition 保持原语不动）：
 * 1. 校验错误必须为 0（警告放行，与「签发前预检」同口径）；
 * 2. 至少 1 张场景卡 + 1 条打分规则——ISSUED 只读，空壳签发后永远无法跑批也无法补救；
 * 3. 重派生 + 加载门禁通过（签下来就能加载，不留 DERIVED_DRIFT）。
 * 失败抛 `PackageStoreError`，code 前缀 `ISSUE_GATE_*`。
 *
 * 派生调用约定（勿「优化」掉任一次）：
 * - 本函数内 `derivePackage` = 签前可加载性断言（消费 verifyDerived + 回执 sources/derived 计数）；
 * - 调用方在 `transition` **之后必须再 derive 一次**——状态位/issueRecord 改写了 package.yaml，
 *   不重派生即 DERIVED_DRIFT。两次 derive 语义不同：第一次验「现在能签」，第二次保「签完能加载」。
 */
export function assertIssueReady(versionDir: string): IssueGateResult {
  const report = writeQualityReport(versionDir)
  if (report.errors.length > 0) {
    const codes = [...new Set(report.errors.map((e) => e.code))].join(', ')
    throw new PackageStoreError(
      'ISSUE_GATE_VALIDATION',
      `签发被拒：校验错误 ${report.errors.length} 条（${codes}），先修复再签发`,
    )
  }
  const pkg = loadPackage(versionDir)
  if (pkg.scenarios.length === 0) {
    throw new PackageStoreError(
      'ISSUE_GATE_EMPTY',
      '签发被拒：包内没有任何场景卡（SCN-*）。ISSUED 只读，空壳签发后永远无法跑批也无法补救',
    )
  }
  if (pkg.scoreRules.length === 0) {
    throw new PackageStoreError('ISSUE_GATE_EMPTY', '签发被拒：包内没有任何打分规则（0 规则空壳不得签发）')
  }
  // 吸收清单 P0-3：认证制度一旦启用（任一元素盖章），打分规则须全部认证且未失效——
  // 「部分可信」不进生产线。旧包（无认证位）沿用现状门槛（≥1 条），兼容已签发样例包。
  if (certificationRegimeActive(pkg)) {
    const draft = pkg.scoreRules.filter((r) => certificationStatusOf(r) !== 'certified')
    if (draft.length > 0) {
      throw new PackageStoreError(
        'ISSUE_GATE_CERT',
        `签发被拒：认证制度已启用，但打分规则未全部认证（${draft.map((r) => r.id).join(', ')}）`
        + '——草稿/失效规则须先认证（或移出包）再签发',
      )
    }
  }
  // P0-2：有排除规则则场景必须显式 exclusionRefs（validate 仅 warn，签发升 error）
  if (pkg.exclusionRules.length > 0) {
    const omitted = pkg.scenarios.filter((s) => s.exclusionRefs === undefined)
    if (omitted.length > 0) {
      const ids = omitted.map((s) => s.id).join(', ')
      throw new PackageStoreError(
        'ISSUE_GATE_EXCL_REFS',
        `签发被拒：包内有排除规则，但场景未声明 exclusionRefs（${ids}）——请显式列出后再签发`,
      )
    }
  }
  const manifest = derivePackage(versionDir)
  const gate = verifyDerived(versionDir)
  if (!gate.ok) {
    throw new PackageStoreError('ISSUE_GATE_DRIFT', `签发被拒：加载门禁未过（${gate.code}: ${gate.reason}）`)
  }
  return {
    score: report.score,
    warnings: report.warnings.length,
    scenarios: pkg.scenarios.length,
    scoreRules: pkg.scoreRules.length,
    sources: manifest.sources.length,
    derived: manifest.derived.length,
  }
}
